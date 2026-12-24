/**
 * The `multifox` command. It only picks React's production build (MultiFox is not a React app in
 * development: the development build is several times slower and warns on the terminal) and then
 * starts the CLI. ES imports run before any code in a module, so this cannot live in cli.ts itself.
 */
process.env.NODE_ENV ??= "production";

await import("./cli");

export {};
