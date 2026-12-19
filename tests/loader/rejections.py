"""Exact event ordering, rejection identity and process status on the two CLIs."""

WARNINGS = """process.on('warning', w => console.log('warning', w.name, w.message, w.id))
process.on('exit', code => console.log('exit', code, process._exiting, process.exitCode))
"""
MONITOR = """process.on('uncaughtExceptionMonitor', (e, origin) => console.log('monitor', e.message, origin))
process.on('uncaughtException', (e, origin) => console.log('handler', e.name, e.code, origin))
"""
CATCH = """process.on('unhandledRejection', (reason, promise) => console.log('event', reason, promise === task))
"""
REJECT = """const task = Promise.reject('oops')
setImmediate(() => console.log('continued'))
"""

CASES = {
    'capture-and-restore': {'main.cjs': WARNINGS + MONITOR + """
console.log(process.hasUncaughtExceptionCaptureCallback(), process._exiting)
process.setUncaughtExceptionCaptureCallback(e => {
  console.log('captured', e.message, process.hasUncaughtExceptionCaptureCallback())
  process.setUncaughtExceptionCaptureCallback(null)
})
process.nextTick(() => { throw new Error('tick') })
setImmediate(() => { throw new Error('immediate') })
setTimeout(() => console.log('after', process.hasUncaughtExceptionCaptureCallback()), 30)
"""},
    'capture-validation': {'main.cjs': """
for (const f of [2, false, () => {}, () => {}, null])
  try { process.setUncaughtExceptionCaptureCallback(f) } catch (e) { console.log(e.name, e.message, e.code) }
"""},
    'types': {'main.cjs': MONITOR + """
for (const v of [new TypeError('ouch'), 'bad', 5, undefined, null, Symbol('a'), {}, [1,2], {stack:'s',message:'errish'}])
  Promise.reject(v)
"""},
    'late-handler': {'main.cjs': WARNINGS + CATCH + REJECT + """
process.on('rejectionHandled', p => console.log('later', p === task))
setImmediate(() => task.catch(reason => console.log('catch', reason)))
"""},
    'later-warning': {'main.cjs': WARNINGS + CATCH + REJECT + """
setImmediate(() => task.catch(() => {}))
""", '__flags__': ['--no-warnings']},
    'same-turn': {'main.cjs': WARNINGS + CATCH + """
const task = Promise.reject(1)
const child = Promise.reject(2)
process.nextTick(() => task.catch(console.log))
queueMicrotask(() => child.catch(console.log))
"""},
    'microtask': {'main.cjs': WARNINGS + MONITOR + """
queueMicrotask(() => { throw new Error('microtask') })
Promise.resolve().then(() => { throw new Error('promise') })
setImmediate(() => console.log('still alive'))
"""},
    'during-handler': {'main.cjs': WARNINGS + """
const p = Promise.reject(42)
process.on('unhandledRejection', (r, task) => {
  console.log('event', r, task === p)
  task.catch(() => console.log('in catch'))
})
process.on('rejectionHandled', task => console.log('later', task === p))
"""},
    'from-node-options': {'main.cjs': WARNINGS + REJECT, '__node_options__': '--unhandled-rejections=none'},
}
for mode in ('strict', 'throw', 'none', 'warn', 'warn-with-error-code'):
    for event in (False, True):
        CASES[mode + ('-event' if event else '-no-event')] = {
            'main.cjs': WARNINGS + MONITOR + (CATCH if event else '') + REJECT,
            '__flags__': ['--no-warnings', '--unhandled-rejections=' + mode],
            '__code__': 1 if mode == 'warn-with-error-code' and not event else 0,
        }
