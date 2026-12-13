declare module '*.wasm' {
  const bytes: Uint8Array<ArrayBuffer>;
  export default bytes;
}
declare module 'wasm-git/lg2_async.js' {
  interface Lg2 {
    FS: {
      mkdir(path: string): void;
      chdir(path: string): void;
      writeFile(path: string, data: string | Uint8Array): void;
    };
    callMain(args: string[]): Promise<void>;
  }
  export default function init(options: {
    instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void): object;
    print(line: string): void;
    printErr(line: string): void;
  }): Promise<Lg2>;
}
