/** A Map that forgets its least recently used entries, so a TV left on for weeks stays small. */
export class Bounded<K, V> {
  #map = new Map<K, V>();
  constructor(readonly max: number) {}
  get size(): number { return this.#map.size; }
  has(key: K): boolean { return this.#map.has(key); }
  get(key: K): V | undefined {
    const value = this.#map.get(key);
    if (value !== undefined) { this.#map.delete(key); this.#map.set(key, value); }
    return value;
  }
  /** Without counting as a use: what is looked at doesn't change what is kept, or the order of `entries`. */
  peek(key: K): V | undefined { return this.#map.get(key); }
  set(key: K, value: V): void {
    this.#map.delete(key);
    this.#map.set(key, value);
    if (this.#map.size > this.max) this.#map.delete(this.#map.keys().next().value as K);
  }
  delete(key: K): void { this.#map.delete(key); }
  entries(): [K, V][] { return [...this.#map]; }
}
