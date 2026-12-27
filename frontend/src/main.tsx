import React from 'react';
import ReactDOM from 'react-dom/client';
import '@xyflow/react/dist/style.css';

const root = document.getElementById('root')!;
const atlas = root.hasAttribute('data-atlas-api') || new URLSearchParams(location.search).get('atlas') === '1';
const view = atlas ? import('./atlas/Atlas') : import('./App');
view.then(({ default: View }) => {
  ReactDOM.createRoot(root).render(<React.StrictMode><View /></React.StrictMode>);
});
