module.exports = {
  key: prompt('project', 'draft', text => text.toUpperCase()),
  nested: { type: 'sample' },
};
