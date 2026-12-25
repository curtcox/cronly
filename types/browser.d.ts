/** What the pages' plain scripts put on `window`: Clerk's two loaders and the vendored cronstrue. */
interface Window {
  Clerk: any;
  __internal_ClerkUICtor: any;
  cronstrue: { toString(expression: string): string };
}
