R.start = () => {
  const [exe, option, source] = H.argv;
  if (option === '-p') console.log(H.eval(source, '[eval]'));
  else if (option === '-e') H.eval(source, '[eval]');
  else H.eval(H.readText(option || '-'), option || '[stdin]');
};
