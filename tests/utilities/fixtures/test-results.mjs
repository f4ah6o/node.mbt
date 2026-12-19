export default async function* results(source) {
  for await (const { type, data } of source) {
    if (type === 'test:pass' || type === 'test:fail') {
      yield JSON.stringify([type, data.name, data.testNumber, data.testId, data.parentId, data.classname,
        data.skip, data.expectFailure, data.details.type, data.line, data.column]) + '\n';
    }
  }
}
