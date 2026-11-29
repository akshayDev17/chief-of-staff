// A file imported as its text (Vite's `?raw`), as a test reads wrangler.jsonc,
// and Vite's import.meta.glob, as a test reads every source file.
/// <reference types="vite/client" />
declare module "*?raw" {
  const text: string;
  export default text;
}
