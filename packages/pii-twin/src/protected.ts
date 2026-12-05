declare const sealed: unique symbol;

/** Text checked by the library: the only kind the Provider accepts. */
export type Protected = string & { readonly [sealed]: true };

/** Marks text as protected. Internal: the package does not export it. */
export function seal(text: string): Protected {
  return text as Protected;
}
