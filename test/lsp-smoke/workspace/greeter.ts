// TypeScript fixture: one definition to jump to, one call site to find back,
// and one deliberate type error for the diagnostics probe.
export function greet(name: string): string {
  return `hello ${name}`;
}

export function shout(name: string): string {
  return greet(name).toUpperCase();
}

// Deliberate: greet expects a string. tsserver must complain here.
export const broken = greet(42);
