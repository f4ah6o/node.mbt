export default {
  Scalar(_key, node) {
    if (typeof node.value === 'number') node.value *= 3;
  },
};
