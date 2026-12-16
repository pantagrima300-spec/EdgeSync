import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { PwaUpdates } from './pwa/PwaUpdates.tsx'
import { capturePendingShare } from './share/shareTarget.ts'

capturePendingShare() // before the first render: opened from the share sheet?

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <PwaUpdates />
  </StrictMode>,
)
