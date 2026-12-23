import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource-variable/inter';
import App from './App';
import { AppErrorBoundary } from './app/AppErrorBoundary';
import './index.css';

if (/Linux/i.test(navigator.platform)) document.documentElement.dataset.platform = 'linux';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>
);
