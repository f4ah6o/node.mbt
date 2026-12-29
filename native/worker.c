// Each thread owns its QuickJS context and libuv loop. Cross-thread queues
// contain serialized values and retained shared stores, never JS handles.
#include "host.h"
#include "net.h"
#include <dlfcn.h>
#include <errno.h>
#include <math.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>

void nm_retain_shared(void *bytes);
void nm_release_shared(void *bytes);
int nm_fs_transfer(JSContext *from, int fd, int64_t lease, void *packet);
void nm_fs_rollback(JSContext *from, void *packet);
int64_t nm_fs_adopt(JSContext *ctx, int fd, void *packet);
void nm_fs_discard(void *packet);
void nm_qjs_worker_budget(JSRuntime *rt, size_t growth, size_t limit, void (*oom)(void));
void nm_qjs_wait_hook(JSRuntime *rt,
    JSValue (*fn)(JSContext *, JSValueConst, void *, int, int64_t, double));
int nm_qjs_wait_begin(JSContext *ctx, void *ptr, int size_log2, int64_t expected,
                      double timeout, void (*wake)(void *), void *opaque, void **out);
int nm_qjs_wait_end(JSContext *ctx, void *handle);

typedef struct Agent Agent;
typedef struct Port Port;
typedef struct Worker Worker;

// Only the owner may invoke a lock's callback. Other agents publish grants
// and revocations by id under the same gate as worker shutdown.
typedef struct LockRequest {
    struct LockRequest *next;
    Agent *owner;
    int32_t id;
    bool shared, announced;
} LockRequest;

typedef struct ResourceLock {
    struct ResourceLock *next;
    LockRequest *held, *first, *last;
    size_t length;
    char name[];
} ResourceLock;

typedef struct AsyncWait {
    struct AsyncWait *next;
    Agent *owner;
    JSRuntime *rt;
    JSContext *ctx;
    JSValue view, resolve;
    void *handle;
    uv_timer_t timer;
    atomic_bool notified;
    bool timed, expired;
} AsyncWait;

typedef struct Variable {
    struct Variable *next;
    char *name, *value;
} Variable;

typedef struct {
    size_t refs;
    Variable *first;
} Environment;

typedef struct {
    int32_t fd;
    int64_t lease;
    uint32_t reservation, received;
    int copy;
} FileTicket;

typedef struct {
    int64_t user, system;
    int error;
} CpuUsage;

typedef struct Packet {
    struct Packet *next;
    size_t size, store_count, port_count, file_count;
    uint32_t sender, sequence;
    int response;
    void **stores;
    Port **ports;
    FileTicket *files;
    unsigned char data[];
} Packet;

struct Port {
    uint32_t id;
    Agent *owner;
    Port *next, *peer, *in_transit_to;
    Packet *head, *tail;
    bool enabled, referenced, control, closing, waiting;
    char *topic;
    size_t topic_length;
};

struct Worker {
    Worker *next, *starting;
    Agent *parent, *child;
    Port *parent_end, *child_end, *inbox;
    Environment *environment;
    Packet *startup, *error;
    char *argv;
    size_t argv_length, stack_bytes, gc_growth, heap_limit;
    uv_thread_t thread;
    atomic_bool cancelled, cpu_requested;
    CpuUsage cpu;
    uint32_t id;
    bool online, done, exhausted, cpu_ready, heap_requested, has_failure_status;
    int status;
};

struct Agent {
    Agent *next;
    uv_async_t signal;
    uv_loop_t *loop;
    uint64_t loop_start;
    JSContext *ctx;
    JSValue dispatch, failure;
    AsyncWait *first_wait, *last_wait;
    LockRequest *revoked;
    Worker *workers;
    Port *ports, *last_port, *inbox;
    Environment *environment;
    uint32_t id;
    unsigned deliveries;
    bool closing;
};

static _Thread_local Agent *local;
static _Thread_local Worker *current;
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
// Only internal synchronous reads wait here. JS state never crosses
// threads, and the queue mutex is released for the entire wait.
static pthread_cond_t port_ready = PTHREAD_COND_INITIALIZER;
static atomic_uint next_port, next_worker;
static Agent *agents;
static Worker *starting;
static ResourceLock *locks;
static int32_t (*run_engine)(void *);

static void notify(Agent *agent);

static CpuUsage measure_thread(void) {
    struct rusage usage;
    if (getrusage(RUSAGE_THREAD, &usage) < 0)
        return (CpuUsage){ .error = uv_translate_sys_error(errno) };
    return (CpuUsage){
        .user = (int64_t)usage.ru_utime.tv_sec * 1000000 + usage.ru_utime.tv_usec,
        .system = (int64_t)usage.ru_stime.tv_sec * 1000000 + usage.ru_stime.tv_usec,
    };
}

static JSValue usage_value(JSContext *ctx, CpuUsage usage) {
    if (usage.error) return JS_NewInt32(ctx, usage.error);
    JSValue result = JS_NewObject(ctx);
    if (JS_IsException(result)) return result;
    if (JS_DefinePropertyValueStr(ctx, result, "user", JS_NewInt64(ctx, usage.user), JS_PROP_C_W_E) < 0 ||
        JS_DefinePropertyValueStr(ctx, result, "system", JS_NewInt64(ctx, usage.system), JS_PROP_C_W_E) < 0) {
        JS_FreeValue(ctx, result);
        return JS_EXCEPTION;
    }
    return result;
}

void nm_register_worker_runner(int32_t (*run)(void *)) {
    // Registered once before spawning. The callback drives only this thread's
    // engine, with static stage names and no shared MoonBit heap state.
    run_engine = run;
}

void nm_worker_loop_started(void) {
    // The main thread first enters the loop after its entry script. A
    // worker's bootstrap is itself part of that worker's active duration.
    if (local && !local->loop_start) local->loop_start = uv_hrtime();
}

int nm_worker_cancelled(void) {
    if (!current) return 0;
    if (atomic_load_explicit(&current->cancelled, memory_order_acquire)) return 1;
    // A CPU-bound worker may not reach its next libuv turn. Interrupt
    // checkpoints can sample the current OS thread without calling JS.
    if (atomic_load_explicit(&current->cpu_requested, memory_order_acquire)) {
        CpuUsage usage = measure_thread();
        pthread_mutex_lock(&gate);
        current->cpu = usage;
        current->cpu_ready = true;
        atomic_store_explicit(&current->cpu_requested, false, memory_order_release);
        notify(current->parent);
        pthread_mutex_unlock(&gate);
    }
    return 0;
}

static int interrupt(JSRuntime *rt, void *opaque) {
    return nm_worker_cancelled();
}

// Called by the child allocator. No locks, JS heap allocations or callbacks
// into the parent. The parent only inspects exhausted after done is published.
static void memory_exhausted(void) {
    current->exhausted = true;
    atomic_store_explicit(&current->cancelled, true, memory_order_release);
}

static void notify(Agent *agent) {
    if (agent && !agent->closing) uv_async_send(&agent->signal);
}

static void dispatch(uv_async_t *signal) {
    Agent *agent = signal->data;
    agent->deliveries = 0;
    if (!agent->closing && !JS_IsUndefined(agent->dispatch))
        nm_enqueue(agent->ctx, agent->dispatch, 0, NULL);
}

// A message handler can synchronously enqueue its successor forever.
// Return to libuv after a bounded batch so timers and I/O can make progress.
static void continue_dispatch(void) {
    if (++local->deliveries >= 256) notify(local);
    else nm_enqueue(local->ctx, local->dispatch, 0, NULL);
}

// The engine calls this under its waiter mutex. A notifying thread may only
// signal another agent, never touch the other runtime's JS state. Local
// notifications queue a completion even if there are no referenced handles.
static void wake_wait(void *opaque) {
    AsyncWait *wait = opaque;
    atomic_store_explicit(&wait->notified, true, memory_order_release);
    if (local == wait->owner) dispatch(&local->signal);
    else uv_async_send(&wait->owner->signal);
}

static void expire_wait(uv_timer_t *timer) {
    AsyncWait *wait = timer->data;
    wait->expired = true;
    dispatch(&wait->owner->signal);
}

static void free_wait(uv_handle_t *handle) {
    AsyncWait *wait = handle->data;
    js_free_rt(wait->rt, wait);
}

static void release_wait(AsyncWait *wait) {
    if (wait->handle) nm_qjs_wait_end(wait->ctx, wait->handle);
    JS_FreeValue(wait->ctx, wait->resolve);
    JS_FreeValue(wait->ctx, wait->view);
    JS_FreeContext(wait->ctx);
    if (wait->timed) uv_close((uv_handle_t *)&wait->timer, free_wait);
    else js_free_rt(wait->rt, wait);
}

static JSValue wait_async(JSContext *ctx, JSValueConst view, void *ptr, int size_log2,
                          int64_t expected, double timeout) {
    AsyncWait *wait = js_mallocz(ctx, sizeof(*wait));
    if (!wait) return JS_EXCEPTION;
    wait->owner = local;
    wait->ctx = JS_DupContext(ctx);
    wait->rt = JS_GetRuntime(ctx);
    wait->view = JS_DupValue(ctx, view);
    wait->resolve = JS_UNDEFINED;
    atomic_init(&wait->notified, false);
    int status = nm_qjs_wait_begin(ctx, ptr, size_log2, expected, timeout,
                                   wake_wait, wait, &wait->handle);
    JSValue result = JS_UNDEFINED;
    if (status < 0) goto fail;
    result = JS_NewObject(ctx);
    if (JS_IsException(result) ||
        JS_DefinePropertyValueStr(ctx, result, "async", JS_NewBool(ctx, !status), JS_PROP_C_W_E) < 0)
        goto fail;
    JSValue value;
    if (status) {
        value = JS_NewString(ctx, status == 1 ? "not-equal" : "timed-out");
    } else {
        // The Promise and timer themselves must not keep the loop alive.
        if (timeout > 0 && timeout < 0x1p63) {
            uv_loop_t *loop = nm_loop(ctx);
            int rc = uv_timer_init(loop, &wait->timer);
            if (!rc) {
                wait->timed = true;
                wait->timer.data = wait;
                uv_update_time(loop);
                rc = uv_timer_start(&wait->timer, expire_wait, (uint64_t)ceil(timeout), 0);
                uv_unref((uv_handle_t *)&wait->timer);
            }
            if (rc < 0) {
                JS_Throw(ctx, nm_error(ctx, rc, "Atomics.waitAsync", NULL));
                goto fail;
            }
        }
        JSValue functions[2];
        value = JS_NewPromiseCapability(ctx, functions);
        if (JS_IsException(value)) goto fail;
        wait->resolve = functions[0];
        JS_FreeValue(ctx, functions[1]);
    }
    if (JS_IsException(value) ||
        JS_DefinePropertyValueStr(ctx, result, "value", value, JS_PROP_C_W_E) < 0)
        goto fail;
    if (status) release_wait(wait);
    else {
        if (local->last_wait) local->last_wait->next = wait;
        else local->first_wait = wait;
        local->last_wait = wait;
    }
    return result;
fail:
    JS_FreeValue(ctx, result);
    release_wait(wait);
    return JS_EXCEPTION;
}

static int poll_wait(void) {
    AsyncWait *prev = NULL;
    for (AsyncWait *wait = local->first_wait; wait; prev = wait, wait = wait->next) {
        if (!wait->expired && !atomic_load_explicit(&wait->notified, memory_order_acquire))
            continue;
        if (prev) prev->next = wait->next;
        else local->first_wait = wait->next;
        if (local->last_wait == wait) local->last_wait = prev;
        int notified = nm_qjs_wait_end(wait->ctx, wait->handle);
        wait->handle = NULL;
        JSValue message = JS_NewString(wait->ctx, notified ? "ok" : "timed-out");
        JSValue result = JS_IsException(message) ? JS_EXCEPTION :
            JS_Call(wait->ctx, wait->resolve, JS_UNDEFINED, 1, &message);
        JS_FreeValue(wait->ctx, message);
        bool failed = JS_IsException(result);
        JS_FreeValue(wait->ctx, result);
        release_wait(wait);
        continue_dispatch();
        return failed ? -1 : 1;
    }
    return 0;
}

static void update_reference(void) {
    bool referenced = false;
    for (Port *p = local->ports; p; p = p->next) {
        if (p->referenced) {
            referenced = true;
            break;
        }
    }
    if (referenced) uv_ref((uv_handle_t *)&local->signal);
    else uv_unref((uv_handle_t *)&local->signal);
}

static void discard_files(Packet *packet) {
    if (packet->file_count) nm_fs_discard(packet);
    for (size_t i = 0; i < packet->file_count; ++i) {
        FileTicket *item = &packet->files[i];
        if (item->reservation && item->copy >= 0) close(item->copy);
    }
    free(packet->files);
}

static void free_packet(Packet *packet) {
    if (!packet) return;
    discard_files(packet);
    for (size_t i = 0; i < packet->store_count; i++)
        nm_release_shared(packet->stores[i]);
    free(packet->stores);
    free(packet->ports);
    free(packet);
}

static Packet *serialize(JSContext *ctx, JSValueConst value) {
    size_t size, count;
    uint8_t **stores = NULL;
    // This format is internal to this live pair of runtimes. Never accept
    // caller-supplied serialization bytes, or enable bytecode loading.
    uint8_t *wire = JS_WriteObject2(ctx, &size, value,
                                    JS_WRITE_OBJ_REFERENCE | JS_WRITE_OBJ_SAB,
                                    &stores, &count);
    if (!wire) return NULL;
    Packet *packet = size <= SIZE_MAX - sizeof(Packet)
        ? calloc(1, sizeof(Packet) + size) : NULL;
    if (packet && count) {
        packet->stores = calloc(count, sizeof(*packet->stores));
        if (!packet->stores) {
            free(packet);
            packet = NULL;
        }
    }
    if (packet) {
        packet->size = size;
        memcpy(packet->data, wire, size);
        packet->store_count = count;
        for (size_t i = 0; i < count; i++) {
            nm_retain_shared(stores[i]);
            packet->stores[i] = stores[i];
        }
    } else {
        JS_ThrowOutOfMemory(ctx);
    }
    js_free(ctx, wire);
    js_free(ctx, stores);
    return packet;
}

// BroadcastChannel has no transfer list. Each subscriber gets a separate
// queue entry and keeps the shared stores alive until its own dispatch.
static Packet *broadcast_copy(Packet *packet) {
    Packet *copy = calloc(1, sizeof(Packet) + packet->size);
    if (!copy) return NULL;
    if (packet->store_count) {
        copy->stores = calloc(packet->store_count, sizeof(*copy->stores));
        if (!copy->stores) {
            free(copy);
            return NULL;
        }
        copy->store_count = packet->store_count;
        for (size_t i = 0; i < copy->store_count; i++) {
            copy->stores[i] = packet->stores[i];
            nm_retain_shared(copy->stores[i]);
        }
    }
    copy->size = packet->size;
    memcpy(copy->data, packet->data, packet->size);
    return copy;
}

// All changes to ownership, peer links and queues are made under gate.
// Only the owning thread may change its own list of ports.
static void attach(Port *p) {
    p->owner = local;
    p->in_transit_to = NULL;
    // Broadcast subscribers drain in creation order on a single loop.
    // Direct channels and worker control messages retain their priority.
    if (p->topic && local->last_port) {
        p->next = NULL;
        local->last_port->next = p;
    } else {
        p->next = local->ports;
        local->ports = p;
    }
    if (!p->next) local->last_port = p;
}

static void detach(Port *p) {
    Port **slot = &local->ports;
    Port *previous = NULL;
    while (*slot && *slot != p) {
        previous = *slot;
        slot = &previous->next;
    }
    if (local->last_port == p) local->last_port = previous;
    if (*slot) *slot = p->next;
    p->next = NULL;
    p->owner = NULL;
    p->enabled = p->referenced = false;
}

static Port *lookup(uint32_t id) {
    for (Port *p = local->ports; p; p = p->next)
        if (p->id == id) return p;
    return NULL;
}

static Agent *find_agent(uint32_t id) {
    for (Agent *a = agents; a; a = a->next)
        if (a->id == id) return a;
    return NULL;
}

// A thread id is addressable immediately after construction, before its
// runtime has finished loading. Keep its inbox in exactly one registry.
static Port *find_inbox(uint32_t id) {
    Agent *a = find_agent(id);
    if (a) return a->inbox;
    for (Worker *w = starting; w; w = w->starting)
        if (w->id == id) return w->inbox;
    return NULL;
}

static void remove_starting(Worker *w) {
    Worker **slot = &starting;
    while (*slot && *slot != w) slot = &(*slot)->starting;
    if (*slot) *slot = w->starting;
    w->starting = NULL;
}

static void release_environment(Environment *env) {
    if (!env || --env->refs) return;
    while (env->first) {
        Variable *item = env->first;
        env->first = item->next;
        free(item->name);
        free(item->value);
        free(item);
    }
    free(env);
}

static Port *endpoint(bool referenced) {
    Port *p = calloc(1, sizeof(*p));
    if (!p) return NULL;
    p->id = atomic_fetch_add(&next_port, 1) + 1;
    p->control = p->enabled = true;
    p->referenced = referenced;
    return p;
}

static Port *channel(void) {
    Port *a = calloc(1, sizeof(*a));
    Port *b = calloc(1, sizeof(*b));
    if (!a || !b) {
        free(a);
        free(b);
        return NULL;
    }
    a->id = atomic_fetch_add(&next_port, 1) + 1;
    b->id = atomic_fetch_add(&next_port, 1) + 1;
    a->peer = b;
    b->peer = a;
    return a;
}

static Packet *take(Port *p) {
    Packet *packet = p->head;
    if (packet) {
        p->head = packet->next;
        packet->next = NULL;
        if (!p->head) p->tail = NULL;
        for (size_t i = 0; i < packet->port_count; i++) attach(packet->ports[i]);
    }
    return packet;
}

static void enqueue(Port *p, Packet *packet) {
    if (p->tail) p->tail->next = packet;
    else p->head = packet;
    p->tail = packet;
    if (p->waiting) pthread_cond_broadcast(&port_ready);
    if (p->enabled) notify(p->owner);
}

static bool acknowledge(uint32_t sender, uint32_t sequence, int status) {
    Agent *a = find_agent(sender);
    if (!a) return true;
    Packet *ack = calloc(1, sizeof(*ack));
    if (!ack) return false;
    ack->sender = current ? current->id : 0;
    ack->sequence = sequence;
    ack->response = status;
    enqueue(a->inbox, ack);
    return true;
}

// Unreceived transfers form a tree. Release it iteratively when the target
// closes so a long chain of transferred channels cannot exhaust the stack.
static void discard(Port *p) {
    if (p->owner) detach(p);
    Port *pending = p;
    while (pending) {
        p = pending;
        pending = p->next;
        if (p->peer) {
            p->peer->peer = NULL;
            if (p->peer->waiting) pthread_cond_broadcast(&port_ready);
            notify(p->peer->owner);
        }
        for (Packet *packet = p->head; packet;) {
            Packet *next = packet->next;
            for (size_t i = 0; i < packet->port_count; i++) {
                packet->ports[i]->next = pending;
                pending = packet->ports[i];
            }
            free_packet(packet);
            packet = next;
        }
        free(p->topic);
        free(p);
    }
}

static int collect_ports(JSContext *ctx, Packet *packet, JSValueConst ids, uint32_t **out) {
    uint32_t count;
    JSValue size = JS_GetPropertyStr(ctx, ids, "length");
    int rc = JS_ToUint32(ctx, &count, size);
    JS_FreeValue(ctx, size);
    if (rc < 0 || !count) return rc;
    packet->ports = calloc(count, sizeof(*packet->ports));
    uint32_t *indices = calloc(count, sizeof(*indices));
    if (!packet->ports || !indices) {
        free(indices);
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    for (uint32_t i = 0; i < count; i++) {
        JSValue v = JS_GetPropertyUint32(ctx, ids, i);
        rc = JS_ToUint32(ctx, indices + i, v);
        JS_FreeValue(ctx, v);
        if (rc < 0) {
            free(indices);
            return -1;
        }
    }
    *out = indices;
    packet->port_count = count;
    return 0;
}

// A descriptor number alone cannot identify the open file after a close.
// Carry its lease separately from the serialized graph and change ownership
// only once all the packet's endpoints have passed validation.
static int collect_files(JSContext *ctx, Packet *packet, JSValueConst files) {
    if (JS_IsUndefined(files)) return 0;
    uint32_t count;
    JSValue length = JS_GetPropertyStr(ctx, files, "length");
    int rc = JS_ToUint32(ctx, &count, length);
    JS_FreeValue(ctx, length);
    if (rc < 0 || !count) return rc;
    packet->files = calloc(count, sizeof(*packet->files));
    if (!packet->files) {
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    for (uint32_t i = 0; i < count; ++i) {
        JSValue ticket = JS_GetPropertyUint32(ctx, files, i);
        if (JS_IsException(ticket)) return -1;
        JSValue fd = JS_GetPropertyUint32(ctx, ticket, 0);
        JSValue lease = JS_GetPropertyUint32(ctx, ticket, 1);
        rc = JS_ToInt32(ctx, &packet->files[i].fd, fd);
        if (!rc) rc = JS_ToInt64(ctx, &packet->files[i].lease, lease);
        /* File leases are non-zero. A TCP reservation carries its own
           loop-local id instead, and never goes through fs adoption. */
        if (!rc && !packet->files[i].lease) {
            JSValue id = JS_GetPropertyUint32(ctx, ticket, 2);
            rc = JS_ToUint32(ctx, &packet->files[i].reservation, id);
            JS_FreeValue(ctx, id);
            if (!rc && !packet->files[i].reservation) {
                JS_ThrowTypeError(ctx, "Invalid socket reservation");
                rc = -1;
            }
            packet->files[i].copy = -1;
        }
        JS_FreeValue(ctx, lease);
        JS_FreeValue(ctx, fd);
        JS_FreeValue(ctx, ticket);
        if (rc < 0) return -1;
    }
    packet->file_count = count;
    return 0;
}

static bool transfer_files(Packet *packet) {
    for (size_t i = 0; i < packet->file_count; ++i) {
        FileTicket *file = &packet->files[i];
        int rc;
        if (file->reservation) {
            file->copy = nm_net_dup_reservation(local->ctx, file->reservation, file->fd);
            rc = file->copy;
        } else {
            rc = nm_fs_transfer(local->ctx, file->fd, file->lease, packet);
        }
        if (rc < 0) {
            nm_fs_rollback(local->ctx, packet);
            return false;
        }
    }
    return true;
}

static JSValue adopt_files(JSContext *ctx, Packet *packet) {
    JSValue files = JS_NewArray(ctx);
    if (JS_IsException(files)) return files;
    for (size_t i = 0; i < packet->file_count; ++i) {
        FileTicket *file = &packet->files[i];
        if (file->reservation) {
            JSValue info = nm_net_receive_reservation(ctx, file->copy, &file->received);
            file->copy = -1;
            if (JS_IsException(info) || JS_SetPropertyUint32(ctx, files, i, info) < 0) goto fail;
            continue;
        }
        int fd = file->fd;
        int64_t lease = nm_fs_adopt(ctx, fd, packet);
        if (!lease) {
            JS_ThrowTypeError(ctx, "FileHandle became unavailable during transfer");
            goto fail;
        }
        JSValue entry = JS_NewArray(ctx);
        if (JS_IsException(entry)) goto fail;
        if (JS_SetPropertyUint32(ctx, entry, 0, JS_NewInt32(ctx, fd)) < 0 ||
            JS_SetPropertyUint32(ctx, entry, 1, JS_NewInt64(ctx, lease)) < 0) {
            JS_FreeValue(ctx, entry);
            goto fail;
        }
        if (JS_SetPropertyUint32(ctx, files, i, entry) < 0) goto fail;
    }
    packet->file_count = 0;
    return files;
fail:
    for (size_t i = 0; i < packet->file_count; ++i) {
        uint32_t id = packet->files[i].received;
        if (id) nm_net_drop_reservation(ctx, id);
    }
    JS_FreeValue(ctx, files);
    return JS_EXCEPTION;
}

// Validate the complete transfer list before moving any port. The lock also
// covers enqueue, so another agent cannot move the destination in between.
static bool transfer_ports(Packet *packet, uint32_t *indices, Port *src, Port *to) {
    for (size_t i = 0; i < packet->port_count; i++) {
        Port *p = lookup(indices[i]);
        if (!p || p == src || p->control || p->closing) return false;
        for (Port *target = to; target; target = target->in_transit_to)
            if (target == p) return false;
        for (size_t j = 0; j < i; j++)
            if (packet->ports[j] == p) return false;
        packet->ports[i] = p;
    }
    if (!transfer_files(packet)) return false;
    for (size_t i = 0; i < packet->port_count; i++) {
        detach(packet->ports[i]);
        packet->ports[i]->in_transit_to = to;
    }
    return true;
}

static JSValue pair(JSContext *ctx, uint32_t a, uint32_t b) {
    JSValue v = JS_NewArray(ctx);
    if (JS_IsException(v)) return v;
    if (JS_SetPropertyUint32(ctx, v, 0, JS_NewUint32(ctx, a)) < 0 ||
        JS_SetPropertyUint32(ctx, v, 1, JS_NewUint32(ctx, b)) < 0) {
        JS_FreeValue(ctx, v);
        return JS_EXCEPTION;
    }
    return v;
}

static JSValue event(JSContext *ctx, const char *kind, uint32_t id, Packet *packet,
                     int status) {
    JSValue data = packet && packet->size
        ? JS_ReadObject(ctx, packet->data, packet->size, JS_READ_OBJ_REFERENCE | JS_READ_OBJ_SAB)
        : JS_NewInt32(ctx, status);
    if (JS_IsException(data)) {
        free_packet(packet);
        return JS_EXCEPTION;
    }
    JSValue args = JS_NewArray(ctx);
    JSValue ids = JS_NewArray(ctx);
    if (packet) {
        if (packet->sequence) {
            JS_SetPropertyUint32(ctx, args, 4, JS_NewUint32(ctx, packet->sender));
            JS_SetPropertyUint32(ctx, args, 5, JS_NewUint32(ctx, packet->sequence));
        }
        for (size_t i = 0; i < packet->port_count; i++)
            JS_SetPropertyUint32(ctx, ids, i, JS_NewUint32(ctx, packet->ports[i]->id));
        if (packet->file_count) {
            JSValue files = adopt_files(ctx, packet);
            if (JS_IsException(files) ||
                JS_DefinePropertyValueStr(ctx, ids, "files", files, JS_PROP_C_W_E) < 0) {
                free_packet(packet);
                JS_FreeValue(ctx, args);
                JS_FreeValue(ctx, ids);
                JS_FreeValue(ctx, data);
                return JS_EXCEPTION;
            }
        }
        free_packet(packet);
    }
    JS_SetPropertyUint32(ctx, args, 0, JS_NewString(ctx, kind));
    JS_SetPropertyUint32(ctx, args, 1, JS_NewUint32(ctx, id));
    JS_SetPropertyUint32(ctx, args, 2, data);
    JS_SetPropertyUint32(ctx, args, 3, ids);
    return args;
}

#define BIND(name) static JSValue name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)

// structuredClone changes the lease even within one realm, so a finalizer
// retained by the old wrapper cannot close the new wrapper's descriptor.
BIND(move_files) {
    Packet packet = {0};
    JSValue result = JS_EXCEPTION;
    if (collect_files(ctx, &packet, argv[0]) == 0) {
        if (transfer_files(&packet)) result = adopt_files(ctx, &packet);
        else JS_ThrowTypeError(ctx, "Invalid FileHandle transfer");
    }
    discard_files(&packet);
    return result;
}

// Web Locks share one FIFO per name across all worker loops. A run of
// readers can proceed together. A queued writer prevents later readers
// from bypassing it. Wake only owners whose requests actually changed.
static void grant_locks(ResourceLock *group) {
    while (group->first) {
        LockRequest *r = group->first;
        if (group->held && !(group->held->shared && r->shared)) break;
        group->first = r->next;
        if (!group->first) group->last = NULL;
        r->next = group->held;
        group->held = r;
        notify(r->owner);
    }
}

static bool trim_locks(ResourceLock **slot) {
    ResourceLock *group = *slot;
    if (!group->held && !group->first) {
        *slot = group->next;
        free(group);
        return true;
    }
    grant_locks(group);
    return false;
}

static int32_t lock_event(void) {
    if (local->revoked) {
        LockRequest *r = local->revoked;
        local->revoked = r->next;
        int32_t id = r->id;
        free(r);
        return -id;
    }
    for (ResourceLock *group = locks; group; group = group->next) {
        // Held locks are newest first for query(). Notify the oldest newly
        // granted reader first when several became eligible together.
        LockRequest *grant = NULL;
        for (LockRequest *r = group->held; r; r = r->next)
            if (r->owner == local && !r->announced) grant = r;
        if (grant) {
            grant->announced = true;
            return grant->id;
        }
    }
    return 0;
}

BIND(next_lock_event) {
    pthread_mutex_lock(&gate);
    int32_t id = lock_event();
    pthread_mutex_unlock(&gate);
    return JS_NewInt32(ctx, id);
}

BIND(request_lock) {
    int32_t id;
    if (argc < 5 || JS_ToInt32(ctx, &id, argv[1]) < 0 || id <= 0)
        return JS_ThrowTypeError(ctx, "Invalid lock request");
    bool shared = JS_ToBool(ctx, argv[2]);
    bool available_only = JS_ToBool(ctx, argv[3]);
    bool steal = JS_ToBool(ctx, argv[4]);
    size_t len;
    const char *name = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!name) return JS_EXCEPTION;
    LockRequest *request = calloc(1, sizeof(*request));
    if (!request || len > SIZE_MAX - sizeof(ResourceLock)) {
        JS_FreeCString(ctx, name);
        free(request);
        return JS_ThrowOutOfMemory(ctx);
    }
    request->id = id;
    request->owner = local;
    request->shared = shared;
    pthread_mutex_lock(&gate);
    ResourceLock *group = locks;
    while (group && (group->length != len || memcmp(group->name, name, len)))
        group = group->next;
    if (!group) {
        group = calloc(1, sizeof(*group) + len);
        if (!group) {
            pthread_mutex_unlock(&gate);
            JS_FreeCString(ctx, name);
            free(request);
            return JS_ThrowOutOfMemory(ctx);
        }
        group->length = len;
        memcpy(group->name, name, len);
        group->next = locks;
        locks = group;
    }
    if (steal) {
        while (group->held) {
            LockRequest *r = group->held;
            group->held = r->next;
            r->next = r->owner->revoked;
            r->owner->revoked = r;
            notify(r->owner);
        }
    }
    int status;
    if (!group->held || (!group->first && shared && group->held->shared)) {
        request->announced = true;
        request->next = group->held;
        group->held = request;
        status = 1;
    } else if (available_only) {
        free(request);
        status = -1;
    } else {
        if (group->last) group->last->next = request;
        else group->first = request;
        group->last = request;
        status = 0;
    }
    pthread_mutex_unlock(&gate);
    JS_FreeCString(ctx, name);
    return JS_NewInt32(ctx, status);
}

static bool drop_requests(LockRequest **first, LockRequest **last, int32_t id) {
    LockRequest *prev = NULL;
    bool removed = false;
    for (LockRequest **slot = first; *slot;) {
        LockRequest *r = *slot;
        if (r->owner == local && (!id || r->id == id)) {
            *slot = r->next;
            if (last && *last == r) *last = prev;
            free(r);
            if (id) return true;
            removed = true;
        } else {
            prev = r;
            slot = &r->next;
        }
    }
    return removed;
}

// id == 0 removes every request for a departing agent.
static int release_locks(int32_t id) {
    if (drop_requests(&local->revoked, NULL, id) && id) return -1;
    for (ResourceLock **slot = &locks; *slot;) {
        ResourceLock *group = *slot;
        bool removed = drop_requests(&group->first, &group->last, id);
        if (drop_requests(&group->held, NULL, id)) removed = true;
        if (removed) {
            bool removed_group = trim_locks(slot);
            if (id) return 1;
            if (removed_group) continue;
        }
        slot = &group->next;
    }
    return 0;
}

BIND(release_lock) {
    int32_t id;
    if (argc < 1 || JS_ToInt32(ctx, &id, argv[0]) < 0 || id <= 0)
        return JS_ThrowTypeError(ctx, "Invalid lock request");
    pthread_mutex_lock(&gate);
    int result = release_locks(id);
    pthread_mutex_unlock(&gate);
    return JS_NewInt32(ctx, result);
}

typedef struct LockInfo {
    struct LockInfo *next;
    uint32_t owner;
    bool shared, pending;
    size_t length;
    char name[];
} LockInfo;

BIND(query_locks) {
    // Snapshot before allocating JS objects so GC and VM hooks never run
    // while the cross-thread mutex is held.
    bool failed = false;
    LockInfo *list = NULL, **end = &list;
    pthread_mutex_lock(&gate);
    for (ResourceLock *group = locks; group && !failed; group = group->next) {
        for (int pending = 0; pending <= 1 && !failed; pending++) {
            for (LockRequest *r = pending ? group->first : group->held; r; r = r->next) {
                // Contention is process-wide. Node's query() only exposes
                // requests belonging to this environment.
                if (r->owner != local) continue;
                LockInfo *info = malloc(sizeof(*info) + group->length);
                if (!info) { failed = true; break; }
                info->next = NULL;
                info->owner = r->owner->id;
                info->shared = r->shared;
                info->pending = pending;
                info->length = group->length;
                memcpy(info->name, group->name, info->length);
                *end = info;
                end = &info->next;
            }
        }
    }
    pthread_mutex_unlock(&gate);
    JSValue result = failed ? JS_ThrowOutOfMemory(ctx) : JS_NewArray(ctx);
    uint32_t index = 0;
    while (list) {
        LockInfo *info = list;
        list = info->next;
        if (!JS_IsException(result)) {
            JSValue name = JS_NewStringLen(ctx, info->name, info->length);
            if (JS_IsException(name) ||
                JS_DefinePropertyValueUint32(ctx, result, index++, name, JS_PROP_C_W_E) < 0 ||
                JS_DefinePropertyValueUint32(ctx, result, index++, JS_NewBool(ctx, info->shared),
                                             JS_PROP_C_W_E) < 0 ||
                JS_DefinePropertyValueUint32(ctx, result, index++, JS_NewBool(ctx, info->pending),
                                             JS_PROP_C_W_E) < 0 ||
                JS_DefinePropertyValueUint32(ctx, result, index++, JS_NewUint32(ctx, info->owner),
                                             JS_PROP_C_W_E) < 0) {
                JS_FreeValue(ctx, result);
                result = JS_EXCEPTION;
            }
        }
        free(info);
    }
    return result;
}

BIND(listen_worker) {
    if (!JS_IsFunction(ctx, argv[0])) return JS_ThrowTypeError(ctx, "Expected worker callback");
    JS_FreeValue(ctx, local->dispatch);
    local->dispatch = JS_DupValue(ctx, argv[0]);
    return JS_UNDEFINED;
}

BIND(make_channel) {
    Port *a = channel();
    if (!a) return JS_ThrowOutOfMemory(ctx);
    pthread_mutex_lock(&gate);
    attach(a);
    attach(a->peer);
    pthread_mutex_unlock(&gate);
    return pair(ctx, a->id, a->peer->id);
}

BIND(subscribe) {
    size_t len;
    const char *topic = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!topic) return JS_EXCEPTION;
    Port *p = endpoint(true);
    if (p) p->topic = malloc(len + 1);
    if (!p || !p->topic) {
        free(p);
        JS_FreeCString(ctx, topic);
        return JS_ThrowOutOfMemory(ctx);
    }
    p->topic_length = len;
    memcpy(p->topic, topic, len + 1);
    JS_FreeCString(ctx, topic);
    pthread_mutex_lock(&gate);
    attach(p);
    pthread_mutex_unlock(&gate);
    update_reference();
    return JS_NewUint32(ctx, p->id);
}

BIND(broadcast) {
    uint32_t id;
    if (JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    Packet *packet = serialize(ctx, argv[1]);
    if (!packet) return JS_EXCEPTION;
    typedef struct Delivery {
        struct Delivery *next;
        Port *to;
        Packet *packet;
    } Delivery;
    bool ok = true;
    Delivery *pending = NULL;
    pthread_mutex_lock(&gate);
    Port *source = lookup(id);
    if (source && source->topic) {
        for (Agent *a = agents; a && ok; a = a->next) {
            for (Port *p = a->ports; p; p = p->next) {
                if (p == source || !p->topic || p->topic_length != source->topic_length ||
                    memcmp(p->topic, source->topic, p->topic_length)) continue;
                Delivery *d = malloc(sizeof(*d));
                if (!d || !(d->packet = broadcast_copy(packet))) {
                    free(d);
                    ok = false;
                    break;
                }
                d->to = p;
                d->next = pending;
                pending = d;
            }
        }
    }
    while (pending) {
        Delivery *next = pending->next;
        if (ok) enqueue(pending->to, pending->packet);
        else free_packet(pending->packet);
        free(pending);
        pending = next;
    }
    pthread_mutex_unlock(&gate);
    free_packet(packet);
    return ok ? JS_UNDEFINED : JS_ThrowOutOfMemory(ctx);
}

// The main thread looks up the destination before JS transfer-list and
// payload getters run. Do not keep a pointer across those callbacks.
BIND(has_thread) {
    uint32_t id;
    if (JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    pthread_mutex_lock(&gate);
    bool present = find_inbox(id) != NULL;
    pthread_mutex_unlock(&gate);
    return JS_NewBool(ctx, present);
}

BIND(post_to_thread) {
    uint32_t id, sequence;
    if (JS_ToUint32(ctx, &id, argv[0]) || JS_ToUint32(ctx, &sequence, argv[1]))
        return JS_EXCEPTION;
    Packet *packet = serialize(ctx, argv[2]);
    if (!packet) return JS_EXCEPTION;
    packet->sender = local->id;
    packet->sequence = sequence;
    uint32_t *ids = NULL;
    if (collect_files(ctx, packet, argv[4]) < 0 ||
        collect_ports(ctx, packet, argv[3], &ids) < 0) {
        free_packet(packet);
        return JS_EXCEPTION;
    }
    pthread_mutex_lock(&gate);
    Port *inbox = find_inbox(id);
    bool delivered = inbox && transfer_ports(packet, ids, NULL, inbox);
    if (delivered) enqueue(inbox, packet);
    else free_packet(packet);
    pthread_mutex_unlock(&gate);
    free(ids);
    update_reference();
    return JS_NewBool(ctx, delivered);
}

BIND(acknowledge_thread) {
    uint32_t sender, sequence;
    int status;
    if (JS_ToUint32(ctx, &sender, argv[0]) || JS_ToUint32(ctx, &sequence, argv[1]) ||
        JS_ToInt32(ctx, &status, argv[2])) return JS_EXCEPTION;
    pthread_mutex_lock(&gate);
    bool ok = acknowledge(sender, sequence, status);
    pthread_mutex_unlock(&gate);
    return ok ? JS_UNDEFINED : JS_ThrowOutOfMemory(ctx);
}

// SHARE_ENV describes a JS environment shared by the participating workers.
// Never use setenv(), which would also alter unrelated native libraries.
// Copy under the lock and build JS values only after dropping it.
BIND(worker_environment) {
    int action;
    if (JS_ToInt32(ctx, &action, argv[0])) return JS_EXCEPTION;
    Environment *env = local->environment;
    if (action == 0) {
        if (!env) {
            env = calloc(1, sizeof(*env));
            if (!env) return JS_ThrowOutOfMemory(ctx);
            env->refs = 1;
            local->environment = env;
        }
        return JS_UNDEFINED;
    }
    if (!env) return JS_ThrowInternalError(ctx, "Missing shared worker environment");
    if (action == 4) {
        pthread_mutex_lock(&gate);
        size_t count = 0;
        for (Variable *p = env->first; p; p = p->next) count++;
        char **names = calloc(count + 1, sizeof(*names));
        size_t copied = 0;
        if (names) {
            for (Variable *p = env->first; p; p = p->next) {
                if (!(names[copied] = strdup(p->name))) break;
                copied++;
            }
        }
        pthread_mutex_unlock(&gate);
        JSValue keys = copied == count ? JS_NewArray(ctx) : JS_ThrowOutOfMemory(ctx);
        for (size_t i = 0; i < copied; i++) {
            if (!JS_IsException(keys) &&
                JS_SetPropertyUint32(ctx, keys, (uint32_t)i, JS_NewString(ctx, names[i])) < 0) {
                JS_FreeValue(ctx, keys);
                keys = JS_EXCEPTION;
            }
            free(names[i]);
        }
        free(names);
        return keys;
    }
    const char *name = JS_ToCString(ctx, argv[1]);
    if (!name) return JS_EXCEPTION;
    const char *value = action == 2 ? JS_ToCString(ctx, argv[2]) : NULL;
    if (action == 2 && !value) {
        JS_FreeCString(ctx, name);
        return JS_EXCEPTION;
    }
    bool ok = true;
    char *copy = NULL;
    pthread_mutex_lock(&gate);
    Variable **slot = &env->first;
    while (*slot && strcmp((*slot)->name, name)) slot = &(*slot)->next;
    Variable *item = *slot;
    if (action == 1 && item) {
        copy = strdup(item->value);
        ok = copy != NULL;
    } else if (action == 2) {
        char *text = strdup(value);
        if (!text) {
            ok = false;
        } else if (item) {
            free(item->value);
            item->value = text;
        } else {
            item = calloc(1, sizeof(*item));
            if (!item || !(item->name = strdup(name))) {
                free(text);
                free(item);
                ok = false;
            } else {
                item->value = text;
                *slot = item;
            }
        }
    } else if (action == 3 && item) {
        *slot = item->next;
        free(item->name);
        free(item->value);
        free(item);
    }
    pthread_mutex_unlock(&gate);
    JS_FreeCString(ctx, name);
    if (value) JS_FreeCString(ctx, value);
    if (!ok) return JS_ThrowOutOfMemory(ctx);
    JSValue result = copy ? JS_NewString(ctx, copy) : JS_UNDEFINED;
    free(copy);
    return result;
}

BIND(change_port) {
    uint32_t id;
    int action;
    if (JS_ToUint32(ctx, &id, argv[0]) || JS_ToInt32(ctx, &action, argv[1])) return JS_EXCEPTION;
    pthread_mutex_lock(&gate);
    Port *port = lookup(id);
    if (port) {
        switch (action) {
            case 0: discard(port); break;
            case 1: port->referenced = true; break;
            case 2: port->referenced = false; break;
            case 3:
                if (port->closing) break;
                port->enabled = true;
                if (port->head || !port->peer) notify(local);
                break;
            case 4: port->enabled = false; break;
            case 5:
            case 6:
                // Suppress new dispatches, except for the remainder of
                // an already running receive loop. Keep both ends paired
                // until JS processes the handle's close callback.
                port->closing = true;
                if (action == 5) port->enabled = false;
                break;
        }
    }
    pthread_mutex_unlock(&gate);
    update_reference();
    return JS_UNDEFINED;
}

BIND(send_port) {
    uint32_t id;
    if (JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    Packet *packet = serialize(ctx, argv[1]);
    if (!packet) return JS_EXCEPTION;
    uint32_t *ids = NULL;
    if (collect_files(ctx, packet, argv[3]) < 0 ||
        collect_ports(ctx, packet, argv[2], &ids) < 0) {
        free_packet(packet);
        return JS_EXCEPTION;
    }
    pthread_mutex_lock(&gate);
    Port *src = lookup(id);
    Port *to = src && !src->closing ? src->peer : NULL;
    bool connected = to != NULL;
    bool self_target = false;
    if (to) {
        for (size_t i = 0; i < packet->port_count; i++)
            if (to->id == ids[i]) self_target = true;
    }
    bool ok = transfer_ports(packet, ids, src, self_target ? NULL : to);
    if (!ok) {
        free_packet(packet);
    } else if (to && !self_target) {
        enqueue(to, packet);
    } else {
        for (size_t i = 0; i < packet->port_count; i++) discard(packet->ports[i]);
        free_packet(packet);
    }
    pthread_mutex_unlock(&gate);
    free(ids);
    update_reference();
    if (!ok) return JS_ThrowTypeError(ctx, "Invalid or cyclic MessagePort transfer");
    if (self_target) return JS_NewInt32(ctx, 2);
    return JS_NewBool(ctx, connected);
}

BIND(read_port) {
    uint32_t id;
    if (JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    const bool wait = argc > 1 && JS_ToBool(ctx, argv[1]);
    pthread_mutex_lock(&gate);
    Port *p = lookup(id);
    // Only the owning JS thread can close or transfer this endpoint.
    // Waking on peer shutdown also covers errors during worker startup.
    if (p && wait) {
        p->waiting = true;
        while (p->peer && !p->head &&
               !(current && atomic_load_explicit(&current->cancelled, memory_order_acquire)))
            pthread_cond_wait(&port_ready, &gate);
        p->waiting = false;
    }
    Packet *packet = p ? take(p) : NULL;
    pthread_mutex_unlock(&gate);
    return packet ? event(ctx, "message", id, packet, 0) : JS_UNDEFINED;
}

static void cancel(Worker *w) {
    if (w->done) return;
    atomic_store_explicit(&w->cancelled, true, memory_order_release);
    pthread_cond_broadcast(&port_ready);
    notify(w->child);
}

// Only the child writes these fields until run_worker publishes done under
// the gate. The exit listeners can replace the default exception status,
// including with zero, before the parent receives the error and exit events.
BIND(worker_failure) {
    int32_t code;
    if (JS_ToInt32(ctx, &code, argv[0]) < 0) return JS_EXCEPTION;
    current->status = code;
    current->has_failure_status = true;
    JS_FreeValue(ctx, local->failure);
    local->failure = JS_DupValue(ctx, argv[1]);
    return JS_UNDEFINED;
}

static void run_worker(void *data) {
    Worker *w = current = data;
    void *engine = nm_open_raw(w->argv, w->argv_length);
    int status = engine ? run_engine(engine) : 1;
    pthread_mutex_lock(&gate);
    if (w->inbox) {
        remove_starting(w);
        for (Packet *p = w->inbox->head; p; p = p->next)
            if (p->size) acknowledge(p->sender, p->sequence, 1);
        discard(w->inbox);
        w->inbox = NULL;
    }
    release_environment(w->environment);
    w->environment = NULL;
    if (w->startup) {
        for (size_t i = 0; i < w->startup->port_count; i++) discard(w->startup->ports[i]);
        free_packet(w->startup);
        w->startup = NULL;
    }
    if (w->child_end) {
        discard(w->child_end);
        w->child_end = NULL;
    }
    if (atomic_load_explicit(&w->cancelled, memory_order_acquire)) w->status = 1;
    else if (!w->has_failure_status) w->status = status;
    w->done = true;
    notify(w->parent);
    pthread_mutex_unlock(&gate);
    current = NULL;
}

static void join_worker(Worker *w) {
    uv_thread_join(&w->thread);
    free_packet(w->error);
    free(w->argv);
    free(w);
}

BIND(spawn_worker) {
    if (!run_engine) return JS_ThrowInternalError(ctx, "No worker runner registered");
    bool shared = argc >= 4 && JS_ToBool(ctx, argv[3]);
    if (shared && !local->environment)
        return JS_ThrowInternalError(ctx, "Missing shared worker environment");
    uint64_t stack, growth, limit;
    if (argc < 7) return JS_ThrowTypeError(ctx, "Missing worker limits");
    if (JS_ToIndex(ctx, &stack, argv[4]) ||
        JS_ToIndex(ctx, &growth, argv[5]) ||
        JS_ToIndex(ctx, &limit, argv[6])) return JS_EXCEPTION;
    // In addition to the QuickJS stack budget, reserve the Wasmtime guest
    // stack limit from wasm.c plus 3 MiB for native callbacks and teardown.
    const size_t reserve = 4 * 1024 * 1024;
    if (!stack || stack > SIZE_MAX - reserve || growth > SIZE_MAX || limit > SIZE_MAX)
        return JS_ThrowRangeError(ctx, "Invalid worker limits");
    size_t length;
    const char *json = JS_ToCStringLen(ctx, &length, argv[0]);
    if (!json) return JS_EXCEPTION;
    Worker *w = calloc(1, sizeof(*w));
    if (w) w->argv = strndup(json, length);
    JS_FreeCString(ctx, json);
    if (!w || !w->argv) {
        free(w);
        return JS_ThrowOutOfMemory(ctx);
    }
    w->argv_length = length;
    w->stack_bytes = (size_t)stack;
    w->gc_growth = (size_t)growth;
    w->heap_limit = (size_t)limit;
    w->startup = serialize(ctx, argv[1]);
    uint32_t *ids = NULL;
    if (!w->startup || collect_files(ctx, w->startup, argv[7]) < 0 ||
        collect_ports(ctx, w->startup, argv[2], &ids) < 0) goto fail;
    w->parent = local;
    w->parent_end = channel();
    if (!w->parent_end) {
        JS_ThrowOutOfMemory(ctx);
        goto fail;
    }
    atomic_init(&w->cancelled, false);
    atomic_init(&w->cpu_requested, false);
    w->id = atomic_fetch_add(&next_worker, 1) + 1;
    w->child_end = w->parent_end->peer;
    w->inbox = endpoint(false);
    if (!w->inbox) {
        JS_ThrowOutOfMemory(ctx);
        goto fail;
    }
    w->parent_end->control = w->child_end->control = true;
    w->parent_end->enabled = w->parent_end->referenced = true;
    pthread_mutex_lock(&gate);
    if (!transfer_ports(w->startup, ids, NULL, w->child_end)) {
        pthread_mutex_unlock(&gate);
        JS_ThrowTypeError(ctx, "Invalid MessagePort transfer");
        goto fail;
    }
    // Leave room outside QuickJS's enforced JS stack for libuv, the native
    // host and shutdown. A JS stack limit must never exceed the OS stack.
    uv_thread_options_t options = {.flags = UV_THREAD_HAS_STACK_SIZE,
                                    .stack_size = w->stack_bytes + reserve};
    if (shared) {
        w->environment = local->environment;
        w->environment->refs++;
    }
    int rc = uv_thread_create_ex(&w->thread, &options, run_worker, w);
    if (rc < 0) {
        release_environment(w->environment);
        if (w->startup->file_count) nm_fs_rollback(ctx, w->startup);
        for (size_t i = 0; i < w->startup->port_count; i++) attach(w->startup->ports[i]);
        pthread_mutex_unlock(&gate);
        JS_Throw(ctx, nm_error(ctx, rc, "uv_thread_create_ex", NULL));
        goto fail;
    }
    attach(w->parent_end);
    w->next = local->workers;
    local->workers = w;
    w->starting = starting;
    starting = w;
    pthread_mutex_unlock(&gate);
    free(ids);
    update_reference();
    return pair(ctx, w->id, w->parent_end->id);
fail:
    free(w->inbox);
    free(w->parent_end);
    free(w->child_end);
    free_packet(w->startup);
    free(w->argv);
    free(w);
    free(ids);
    return JS_EXCEPTION;
}

BIND(terminate_worker) {
    uint32_t id;
    if (JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    pthread_mutex_lock(&gate);
    for (Worker *w = local->workers; w; w = w->next) {
        if (w->id == id) {
            cancel(w);
            break;
        }
    }
    pthread_mutex_unlock(&gate);
    return JS_UNDEFINED;
}

BIND(thread_usage) {
    return usage_value(ctx, measure_thread());
}

BIND(loop_times) {
    uint32_t id = 0;
    const bool here = !argc || JS_IsUndefined(argv[0]);
    if (!here && JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    // Pin the child loop through the read. libuv protects the idle
    // counter itself and includes the currently blocking poll interval.
    pthread_mutex_lock(&gate);
    Agent *owner = here ? local : NULL;
    if (!here) {
        for (Worker *w = local->workers; w; w = w->next) {
            if (w->id == id) {
                owner = w->child;
                break;
            }
        }
    }
    uint64_t start = owner ? owner->loop_start : 0;
    uint64_t idle = start ? uv_metrics_idle_time(owner->loop) : 0;
    uint64_t elapsed = uv_hrtime() - start;
    pthread_mutex_unlock(&gate);
    if (!start) return JS_UNDEFINED;
    uint64_t active = elapsed >= idle ? elapsed - idle : 0;
    JSValue result = JS_NewObject(ctx);
    if (JS_IsException(result)) return result;
    if (JS_DefinePropertyValueStr(ctx, result, "start", JS_NewFloat64(ctx, start / 1e6), JS_PROP_C_W_E) < 0 ||
        JS_DefinePropertyValueStr(ctx, result, "idle", JS_NewFloat64(ctx, idle / 1e6), JS_PROP_C_W_E) < 0 ||
        JS_DefinePropertyValueStr(ctx, result, "active", JS_NewFloat64(ctx, active / 1e6), JS_PROP_C_W_E) < 0) {
        JS_FreeValue(ctx, result);
        return JS_EXCEPTION;
    }
    return result;
}

BIND(loop_events) {
    uv_metrics_t metrics;
    memset(&metrics, 0, sizeof(metrics));
    typedef int (*metrics_fn)(uv_loop_t *, uv_metrics_t *);
    metrics_fn fn = (metrics_fn)dlsym(RTLD_DEFAULT, "uv_metrics_info");
    int rc = fn ? fn(local->loop, &metrics) : 0;
    if (rc < 0) return JS_Throw(ctx, nm_error(ctx, rc, "uv_metrics_info", NULL));
    bool bigint = argc && JS_ToBool(ctx, argv[0]);
    JSValue result = JS_NewObject(ctx);
    if (JS_IsException(result)) return result;
    const char *names[] = {"loopCount", "events", "eventsWaiting"};
    const uint64_t counts[] = {metrics.loop_count, metrics.events, metrics.events_waiting};
    for (size_t i = 0; i < sizeof(counts) / sizeof(counts[0]); ++i) {
        JSValue count = bigint ? JS_NewBigUint64(ctx, counts[i]) : JS_NewFloat64(ctx, counts[i]);
        if (JS_IsException(count) ||
            JS_DefinePropertyValueStr(ctx, result, names[i], count, JS_PROP_C_W_E) < 0) {
            JS_FreeValue(ctx, result);
            return JS_EXCEPTION;
        }
    }
    return result;
}

BIND(request_measurement) {
    uint32_t id;
    if (JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    bool heap = JS_ToBool(ctx, argv[1]);
    bool accepted = false;
    pthread_mutex_lock(&gate);
    for (Worker *w = local->workers; w; w = w->next) {
        if (w->id != id) continue;
        if (w->child && !w->child->closing && !atomic_load(&w->cancelled)) {
            if (heap) w->heap_requested = true;
            else atomic_store_explicit(&w->cpu_requested, true, memory_order_release);
            notify(w->child);
            accepted = true;
        }
        break;
    }
    pthread_mutex_unlock(&gate);
    return JS_NewBool(ctx, accepted);
}

// Consume a single event per dispatcher turn. Queuing the continuation lets
// the same MoonBit checkpoint run ticks and jobs between received packets.
BIND(poll_worker) {
    if (nm_worker_cancelled()) return event(ctx, "terminate", 0, NULL, 1);
    int waited = poll_wait();
    if (waited) return waited > 0 ? JS_UNDEFINED : JS_EXCEPTION;
    const char *kind = NULL;
    uint32_t id = 0;
    Packet *packet = NULL;
    int status = 0;
    Worker *finished = NULL;
    CpuUsage cpu = {0};
    bool sampled = false;
    pthread_mutex_lock(&gate);
    if (current && current->heap_requested) {
        // Inspect a JS heap on its owning loop, never from another
        // worker or in the middle of an interrupted QuickJS operation.
        current->heap_requested = false;
        kind = "heap";
        goto ready;
    }
    status = lock_event();
    if (status) {
        kind = "lock";
        goto ready;
    }
    for (Worker *w = local->workers; w; w = w->next) {
        if (w->cpu_ready) {
            w->cpu_ready = false;
            cpu = w->cpu;
            sampled = true;
            id = w->parent_end->id;
            kind = "cpu";
            goto ready;
        }
        if (!w->online) continue;
        w->online = false;
        id = w->parent_end->id;
        kind = "online";
        goto ready;
    }
    for (Port *p = local->ports; p; p = p->next) {
        if (p->enabled && p->head) {
            id = p->id;
            packet = take(p);
            if (p == local->inbox) {
                kind = packet->size ? "direct" : "ack";
                status = packet->response;
            } else {
                kind = "message";
            }
            goto ready;
        }
        if (p->closing && !p->head) p->enabled = false;
        if (!p->peer && !p->head && !p->control && !p->closing) {
            id = p->id;
            p->closing = true;
            kind = "closing";
            goto ready;
        }
    }
    for (Worker **slot = &local->workers; *slot; slot = &(*slot)->next) {
        Worker *w = *slot;
        id = w->parent_end->id;
        if (w->error) {
            packet = w->error;
            w->error = NULL;
            kind = "error";
            goto ready;
        }
        if (w->done) {
            if (w->exhausted) {
                w->exhausted = false;
                kind = "oom";
                goto ready;
            }
            *slot = w->next;
            status = w->status;
            discard(w->parent_end);
            finished = w;
            kind = "exit";
            goto ready;
        }
    }
ready:
    pthread_mutex_unlock(&gate);
    if (!kind) return JS_UNDEFINED;
    if (finished) join_worker(finished);
    update_reference();
    continue_dispatch();
    JSValue result = event(ctx, kind, id, packet, status);
    if (sampled && !JS_IsException(result)) {
        JSValue values = usage_value(ctx, cpu);
        if (JS_IsException(values) || JS_SetPropertyUint32(ctx, result, 2, values) < 0) {
            JS_FreeValue(ctx, result);
            return JS_EXCEPTION;
        }
    }
    return result;
}

// Primitive throws, bootstrap failures and errors with uncloneable values
// can arrive without a prepared JS descriptor table.
static JSValue basic_worker_error(JSContext *ctx, JSValueConst error) {
    JSValue record = JS_NewObject(ctx);
    if (JS_IsSymbol(error)) {
        JSAtom symbol = JS_ValueToAtom(ctx, error);
        JS_SetPropertyStr(ctx, record, "symbol", JS_AtomToString(ctx, symbol));
        JS_FreeAtom(ctx, symbol);
    } else if (!JS_IsError(ctx, error)) {
        JS_SetPropertyStr(ctx, record, "value", JS_DupValue(ctx, error));
    } else {
        const char *keys[] = {"name", "message", "stack", "code"};
        for (size_t i = 0; i < sizeof(keys) / sizeof(keys[0]); i++) {
            JSValue field = JS_GetPropertyStr(ctx, error, keys[i]);
            if (JS_IsString(field) || JS_IsNumber(field))
                JS_SetPropertyStr(ctx, record, keys[i], field);
            else {
                if (JS_IsException(field)) JS_FreeValue(ctx, JS_GetException(ctx));
                JS_FreeValue(ctx, field);
            }
        }
    }
    return record;
}

int nm_worker_error(JSContext *ctx, JSValueConst error) {
    if (!current) return 0;
    if (nm_worker_cancelled()) return 1;
    JSValue record;
    if (local && !JS_IsUndefined(local->failure)) {
        record = local->failure;
        local->failure = JS_UNDEFINED;
    } else {
        record = basic_worker_error(ctx, error);
    }
    Packet *packet = serialize(ctx, record);
    JS_FreeValue(ctx, record);
    if (!packet) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        JSValue fallback = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, fallback, "code", JS_NewString(ctx, "ERR_WORKER_UNSERIALIZABLE_ERROR"));
        JS_SetPropertyStr(ctx, fallback, "message", JS_NewString(ctx, "Serializing an uncaught exception failed"));
        packet = serialize(ctx, fallback);
        JS_FreeValue(ctx, fallback);
    }
    if (packet) {
        pthread_mutex_lock(&gate);
        free_packet(current->error);
        current->error = packet;
        notify(current->parent);
        pthread_mutex_unlock(&gate);
    }
    return 1;
}

int nm_install_worker(JSContext *ctx, JSValueConst host) {
    Agent *agent = calloc(1, sizeof(*agent));
    if (!agent) {
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    agent->ctx = ctx;
    agent->loop = nm_loop(ctx);
    agent->dispatch = agent->failure = JS_UNDEFINED;
    int rc = uv_async_init(agent->loop, &agent->signal, dispatch);
    if (rc < 0) {
        free(agent);
        JS_Throw(ctx, nm_error(ctx, rc, "uv_async_init", NULL));
        return -1;
    }
    agent->signal.data = local = agent;
    uv_unref((uv_handle_t *)&agent->signal);
    JS_SetCanBlock(JS_GetRuntime(ctx), 1);
    nm_qjs_wait_hook(JS_GetRuntime(ctx), wait_async);
    agent->id = current ? current->id : 0;
    if (!current && !(agent->inbox = endpoint(false))) {
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    pthread_mutex_lock(&gate);
    if (current) {
        remove_starting(current);
        agent->inbox = current->inbox;
        current->inbox = NULL;
        agent->environment = current->environment;
        current->environment = NULL;
    }
    attach(agent->inbox);
    if (agent->inbox->head) notify(agent);
    agent->next = agents;
    agents = agent;
    pthread_mutex_unlock(&gate);
    if (JS_SetPropertyStr(ctx, host, "workerInbox", JS_NewUint32(ctx, agent->inbox->id)) < 0)
        return -1;
    if (current) {
        JSRuntime *rt = JS_GetRuntime(ctx);
        JS_SetInterruptHandler(rt, interrupt, NULL);
        pthread_mutex_lock(&gate);
        current->child = agent;
        Port *p = current->child_end;
        attach(p);
        current->child_end = NULL;
        Packet *initial = current->startup;
        current->startup = NULL;
        for (size_t i = 0; i < initial->port_count; i++) attach(initial->ports[i]);
        agent->loop_start = uv_hrtime();
        current->online = true;
        notify(current->parent);
        pthread_mutex_unlock(&gate);
        // Account for engine setup and apply the caps before decoding the
        // startup graph, compiling the bootstrap or running guest code.
        JS_SetMaxStackSize(rt, current->stack_bytes);
        nm_qjs_worker_budget(rt, current->gc_growth, current->heap_limit, memory_exhausted);
        if (current->exhausted) {
            free_packet(initial);
            JS_ThrowOutOfMemory(ctx);
            return -1;
        }
        JSValue state = event(ctx, "startup", p->id, initial, 0);
        if (JS_IsException(state)) return -1;
        if (JS_SetPropertyStr(ctx, host, "workerState", state) < 0 ||
            nm_bind(ctx, host, "workerFailure", worker_failure, 2) < 0 ||
            JS_SetPropertyStr(ctx, host, "threadId", JS_NewUint32(ctx, current->id)) < 0)
            return -1;
    }
    struct { const char *name; JSCFunction *fn; int arity; } methods[] = {
        {"workerListen", listen_worker, 1}, {"workerChannel", make_channel, 0},
        {"workerPort", change_port, 2}, {"workerSend", send_port, 4},
        {"workerRead", read_port, 1}, {"workerSpawn", spawn_worker, 8},
        {"workerMoveFiles", move_files, 1},
        {"threadCpuUsage", thread_usage, 0}, {"workerMeasure", request_measurement, 2},
        {"workerLoop", loop_times, 1}, {"uvMetricsInfo", loop_events, 1},
        {"workerTerminate", terminate_worker, 1}, {"workerPoll", poll_worker, 0},
        {"workerSubscribe", subscribe, 1}, {"workerBroadcast", broadcast, 2},
        {"workerHasThread", has_thread, 1}, {"workerPost", post_to_thread, 5},
        {"workerAck", acknowledge_thread, 3},
        {"workerEnv", worker_environment, 3},
        {"workerLock", request_lock, 5}, {"workerUnlock", release_lock, 1},
        {"workerLockEvent", next_lock_event, 0}, {"workerLocks", query_locks, 0},
    };
    for (size_t i = 0; i < sizeof(methods)/sizeof(methods[0]); i++)
        if (nm_bind(ctx, host, methods[i].name, methods[i].fn, methods[i].arity) < 0) return -1;
    return 0;
}

static void release_agent(uv_handle_t *handle) {
    free(handle->data);
}

void nm_shutdown_worker(JSContext *ctx) {
    if (!local) return;
    nm_qjs_wait_hook(JS_GetRuntime(ctx), NULL);
    while (local->first_wait) {
        AsyncWait *wait = local->first_wait;
        local->first_wait = wait->next;
        release_wait(wait);
    }
    pthread_mutex_lock(&gate);
    local->closing = true;
    release_locks(0);
    Agent **slot = &agents;
    while (*slot && *slot != local) slot = &(*slot)->next;
    if (*slot) *slot = local->next;
    release_environment(local->environment);
    local->environment = NULL;
    // A target can exit while its sender is waiting for an acknowledgment.
    if (local->inbox) {
        for (Packet *p = local->inbox->head; p; p = p->next)
            if (p->size) acknowledge(p->sender, p->sequence, 1);
    }
    if (current) current->child = NULL;
    for (Worker *w = local->workers; w; w = w->next) cancel(w);
    pthread_mutex_unlock(&gate);
    // Joining while holding the queue lock would prevent children from
    // observing termination or publishing their final status.
    while (local->workers) {
        Worker *w = local->workers;
        local->workers = w->next;
        join_worker(w);
    }
    pthread_mutex_lock(&gate);
    while (local->ports) discard(local->ports);
    pthread_mutex_unlock(&gate);
    JS_FreeValue(ctx, local->dispatch);
    JS_FreeValue(ctx, local->failure);
    uv_close((uv_handle_t *)&local->signal, release_agent);
    local = NULL;
}
