import { render } from 'preact';
import { Root } from './app.tsx';

// The admin page's script, bundled by the service (admin-page.ts). The page
// is drawn into body itself: the welcome sheet has to be a child of it, for
// the print style.

render(<Root />, document.body);
