import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ConferencesApp } from './features/conferences/ConferencesApp';
import './styles.css';
import './conferencesTheme.css';

const container = document.getElementById('root');
if (!container) throw new Error('Root element #root not found');

createRoot(container).render(
  <StrictMode>
    <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <ConferencesApp />
    </BrowserRouter>
  </StrictMode>,
);
