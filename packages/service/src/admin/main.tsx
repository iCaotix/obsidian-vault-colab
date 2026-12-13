import { render } from 'preact';
import { Root } from './app.tsx';

// The script of the admin page, which the service bundles (admin-page.ts). It
// draws the page directly into body, because the print style must have the
// welcome sheet as a child of body.

render(<Root />, document.body);
