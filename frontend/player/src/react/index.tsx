import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { PlayerApp } from './player_app'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PlayerApp />
  </StrictMode>,
)
