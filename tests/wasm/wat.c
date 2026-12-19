// Convert the local, reviewable WAT fixtures to binary modules. Both JS
// runtimes receive exactly the same bytes. No Wasm execution occurs here.
#include <wasmtime.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    FILE *input = fopen(argv[1], "rb");
    if (!input || fseek(input, 0, SEEK_END)) return 3;
    long size = ftell(input);
    if (size < 0 || size > 1024 * 1024 || fseek(input, 0, SEEK_SET)) return 4;
    char *data = malloc(size ? (size_t)size : 1);
    if (!data || fread(data, 1, (size_t)size, input) != (size_t)size) return 5;
    fclose(input);
    wasm_byte_vec_t result;
    wasmtime_error_t *err = wasmtime_wat2wasm(data, (size_t)size, &result);
    free(data);
    if (err) {
        wasm_name_t message;
        wasmtime_error_message(err, &message);
        fprintf(stderr, "%.*s\n", (int)message.size, message.data);
        wasm_name_delete(&message);
        wasmtime_error_delete(err);
        return 6;
    }
    FILE *output = fopen(argv[2], "wb");
    if (!output) return 7;
    size_t count = fwrite(result.data, 1, result.size, output);
    int status = count == result.size && !fclose(output) ? 0 : 8;
    wasm_byte_vec_delete(&result);
    return status;
}
