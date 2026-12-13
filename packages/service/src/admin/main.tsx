import { render } from 'preact';
import { Root } from './app.tsx';

// The page goes directly into body, because the print style must have the
// welcome sheet as a child of body.

render(<Root />, document.body);
