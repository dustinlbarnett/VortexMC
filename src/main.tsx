import {createRoot} from 'react-dom/client';
import '@fontsource-variable/dm-sans/opsz.css';
import '@fontsource-variable/dm-sans/opsz-italic.css';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/outfit';
import App from './App.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(<App />);
