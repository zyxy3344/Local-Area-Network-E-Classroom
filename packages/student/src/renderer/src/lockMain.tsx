import React from 'react'
import { createRoot } from 'react-dom/client'
import LockView from './lock'
import './styles.css'

/** 考试锁定遮罩入口 */
const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <LockView />
    </React.StrictMode>,
  )
}
