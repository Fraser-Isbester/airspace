/** Entry point. Owner: W11 (wires app.ts); W0 ships the minimal mount. */
import './style.css';
import { startApp } from './app';

const root = document.getElementById('app');
if (!root) throw new Error('#app missing from index.html');
startApp(root);
