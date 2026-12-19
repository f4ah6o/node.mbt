export class Counter {
  #value = 6;
  scale(options) { return this.#value * (options?.factor ?? 1); }
}
const counter = new Counter();
console.log(counter.scale({ factor: 7 }), counter.scale());
