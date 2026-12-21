import { lazy, Suspense, useState } from 'react'
import './App.css'
import type { ConfigureSettings } from './pages/ConfigurePage'
import { UploadPage } from './pages/UploadPage'
import { InstallPrompt } from './pwa/InstallPrompt'
import { UpdateToast } from './pwa/UpdateToast'
import type { AnnotatedRow } from './lib/laps/detection'
import type { TelemetryPoint } from './types'

// Split out of the entry chunk: the configure step alone pulls in recharts
// and leaflet, none of which the upload page needs to first paint. The
// service worker precaches these chunks too, so offline use is unaffected.
const ConfigurePage = lazy(() => import('./pages/ConfigurePage').then((m) => ({ default: m.ConfigurePage })))
const RenderPage = lazy(() => import('./pages/RenderPage').then((m) => ({ default: m.RenderPage })))

/** What the upload step produced. Kept through the render step so "Back to
 * settings" doesn't have to re-extract telemetry, which can take minutes. */
interface Session {
  videoFile: File
  duration: number
  telemetry: TelemetryPoint[]
  hasAccel: boolean
}

type Step =
  | { name: 'upload' }
  | { name: 'configure'; session: Session; settings?: ConfigureSettings }
  | { name: 'render'; session: Session; settings: ConfigureSettings; annotatedRows: AnnotatedRow[] }

function App() {
  const [step, setStep] = useState<Step>({ name: 'upload' })

  return (
    <>
      <Suspense fallback={<div className="page" />}>
        {(() => {
          switch (step.name) {
            case 'upload':
              return (
                <UploadPage
                  onUploaded={(videoFile, duration, telemetry, hasAccel) =>
                    setStep({ name: 'configure', session: { videoFile, duration, telemetry, hasAccel } })
                  }
                />
              )
            case 'configure':
              return (
                <ConfigurePage
                  {...step.session}
                  initialSettings={step.settings}
                  onRender={(settings, annotatedRows) => setStep({ name: 'render', session: step.session, settings, annotatedRows })}
                />
              )
            case 'render':
              return (
                <RenderPage
                  videoFile={step.session.videoFile}
                  trimStart={step.settings.trimStart}
                  trimEnd={step.settings.trimEnd}
                  widgets={step.settings.widgets}
                  style={step.settings.style}
                  annotatedRows={step.annotatedRows}
                  onBackToSettings={() => setStep({ name: 'configure', session: step.session, settings: step.settings })}
                  onStartOver={() => setStep({ name: 'upload' })}
                />
              )
          }
        })()}
      </Suspense>
      <InstallPrompt />
      <UpdateToast />
    </>
  )
}

export default App
