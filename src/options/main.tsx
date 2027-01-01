import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/tokens.css';
import '../styles/base.css';
import '../styles/pages.css';
import '../styles/appearance-editor.css';
import { ensurePixelFont } from '../shared/fonts';
import App from './App';

ensurePixelFont();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
