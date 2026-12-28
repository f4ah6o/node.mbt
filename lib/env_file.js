// Capture the environment view after the worker binding has installed its
// local (or SHARE_ENV) proxy. A later assignment to process.env must not
// redirect the host API to the replacement object.
const env = process.env;
const { readFileSync } = R.builtins.fs;
const { parseEnv } = R.builtins.util;
function install(entries) {
  for (const key of Object.keys(entries)) {
    if (!Object.hasOwn(env, key)) env[key] = entries[key];
  }
}
function read(path) {
  try {
    return parseEnv(readFileSync(path, 'utf8'));
  } catch (err) {
    if (err.syscall === 'read' || err.code === 'EISDIR') {
      throw R.codedError(new TypeError("Contents of '" + path + "' should be a valid string."),
                         'ERR_INVALID_ARG_TYPE');
    }
    if (err.path instanceof Uint8Array) err.path = Buffer.from(err.path).toString();
    throw err;
  }
}
process.loadEnvFile = function loadEnvFile(path = undefined) {
  // Whole-file reads also accept file descriptors, while loadEnvFile only
  // accepts paths. Validate before handing the path to the filesystem.
  install(read(R.fsPathOf(path ?? '.env')));
};

const optional = '--env-file-if-exists';
R.isEnvFileOption = key => key === '--env-file' || key === optional;
R.loadStartupEnv = args => {
  const entries = Object.create(null);
  const errors = [];
  for (let i = 0; i < args.length; ++i) {
    const arg = args[i];
    if (arg === '--' || arg === '-' || !arg.startsWith('-')) break;
    const equals = arg.indexOf('=');
    const key = equals < 0 ? arg : arg.slice(0, equals);
    if (!R.isEnvFileOption(key)) {
      // Never treat an eval string, preload name or script argument as
      // configuration. The normal CLI pass will validate these options.
      if (equals < 0 && R.optionTakesValue(key, args[i + 1])) ++i;
      continue;
    }
    const path = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (path === undefined) break;
    try {
      Object.assign(entries, read(path));
    } catch (err) {
      if (err.code === 'ERR_INVALID_ARG_TYPE') {
        errors.push(path + ': invalid format');
      } else if (err.syscall === 'open') {
        if (key === optional) process.stderr.write(path + ' not found. Continuing without it.\n');
        else errors.push(path + ': not found');
      } else throw err;
    }
  }
  if (errors.length) {
    for (const message of errors) process.stderr.write(process.execPath + ': ' + message + '\n');
    process.exit(9);
  }
  // Merge all files first so later files win but inherited entries have
  // priority, including entries explicitly set to the empty string.
  install(entries);
};
