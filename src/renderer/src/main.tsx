import '@fontsource-variable/inter/wght.css'
import './assets/app.css'
import './assets/visual-effects.css'
import './assets/motion.css'

const platform = navigator.platform.toLowerCase()
document.documentElement.dataset.platform = platform.includes('mac')
  ? 'darwin'
  : platform.startsWith('win')
    ? 'win32'
    : 'other'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { bootstrapRenderer } from './bootstrap'

bootstrapRenderer()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
