// isomorphic-git uses the Buffer of Node, which phones do not have. esbuild puts this into the bundle.
export { Buffer } from 'buffer/';
