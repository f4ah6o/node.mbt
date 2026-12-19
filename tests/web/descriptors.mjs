const description = Ctor => {
  const shape = object => Object.keys(object).map(key => {
    const { value, get, set, configurable, enumerable, writable } = Object.getOwnPropertyDescriptor(object, key);
    return [key, typeof value, value?.length, get?.length, set?.length, configurable, enumerable, writable];
  });
  console.log(JSON.stringify([Ctor.name, Ctor.length, shape(Ctor), shape(Ctor.prototype)]));
};
for (const Ctor of [
  Headers, FormData, Request, Response, WebSocket, CloseEvent, Performance, PerformanceEntry,
  PerformanceMark, PerformanceMeasure, PerformanceObserver, PerformanceObserverEntryList,
  PerformanceResourceTiming,
]) description(Ctor);
console.log(Object.getOwnPropertyDescriptor(Performance.prototype, 'nodeTiming').value === performance.nodeTiming);
