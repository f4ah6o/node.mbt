export function compose(flavor, root, file) {
  return flavor.join(root, 'build', '..', file);
}
