'use strict';
const { WriteStream: { prototype: tty } } = require('node:tty');
// Collect the warning event without process-specific PID prefixes.
process.removeAllListeners('warning');
const warnings = [];
process.on('warning', warning => warnings.push([warning.name, warning.code, warning.message]));
const depth = env => tty.getColorDepth(env);
function result(fn) {
  try { return fn(); }
  catch (e) { return [e.name, e.code, e.message]; }
}
const names = [
  'unknown', 'xterm-256color', 'screen-256color', 'rxvt', 'dumb', 'linux',
  'vt220', 'vt100', 'xterm-kitty', 'xterm-kitty-custom', 'XTERM-256', 'TrueColor',
  'xterm-truecolor', 'iTerm.app', 'eterm', 'st', 'xterm-direct', 'xterm-color',
  'con0x24', 'conx9', 'console', 'con0x', 'con1x24-hp', 'rxvt-unicode-24bit',
  'MOSH', 'konsole', 'eterm-color', 'cygwin', 'terminator', 'mlterm', '256',
  'X11', 'dtterm', 'gnome', 'hurd', 'jfbterm', 'putty', 'kterm', 'cons25',
];
console.log(JSON.stringify(names.map(TERM => depth({ TERM }))));
const options = [
  {}, { CI: undefined }, { CI: '1', CI_NAME:'codeship' }, { CI: '1', CIRCLECI:false, APPVEYOR:false },
  { CI: '1', GITEA_ACTIONS:'' }, { CI:'', DRONE:0 }, { CI:1, GITLAB_CI:1 }, {CI:'', TRAVIS:0},
  { TMUX:'1', CI:'1' }, { TMUX:'', COLORTERM:1 }, { TF_BUILD:'', AGENT_NAME:'' },
  { TERM:'dumb', TMUX:'1' }, { NO_COLOR:0, TERM:'vt100' }, { NODE_DISABLE_COLORS:null, TMUX:true },
  { COLORTERM:'truecolor', CI:1 }, { CI:1, GITHUB_ACTIONS:false }, { CI:1, BUILDKITE:0 },
  ...['9.0.0','9.01.0','9.9','10.0','8.35.0','32.3.1','999.','9.0.11'].map(TEAMCITY_VERSION => ({ TEAMCITY_VERSION })),
  ...['Apple_Terminal','MacTerm','HyperTerm','iTerm.app','iTerm2','WezTerm'].map(TERM_PROGRAM => ({ TERM_PROGRAM, COLORTERM:'truecolor' })),
  ...['2.9.1','2','3.0','10.0',0,''].map(TERM_PROGRAM_VERSION => ({ TERM_PROGRAM:'iTerm.app', TERM_PROGRAM_VERSION })),
  ...['0','1','2','3','4','','true',true,false,1,'unset',undefined].map(FORCE_COLOR => ({ FORCE_COLOR, TERM:'linux' })),
  Object.create({CI:'1',GITHUB_ACTIONS:'1',TERM:'xterm-256'}),
  { FORCE_COLOR:'2', NO_COLOR:'1' }, { FORCE_COLOR:'1', NODE_DISABLE_COLORS:'1' }
];
for (const env of options) {
  const d = result(() => depth(env));
  console.log(JSON.stringify([d, result(() => tty.hasColors(env)),
    result(() => tty.hasColors(2 ** d, env)), result(() => tty.hasColors(2 ** d + 1, env))]));
}
for (const args of [[true],[null],[Symbol('c')],[5n],['4'],[()=>{}],[-1],[0],[1],[1.5],[NaN],
    [Infinity],[2 ** 54],[undefined,{}],[{},{}],[2,null],[null,{}]]) {
  console.log(JSON.stringify(result(() => tty.hasColors(...args))));
}
process.nextTick(() => console.log(JSON.stringify(warnings)));
