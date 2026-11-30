# Unused components (archived 2026-11)

Import-graph audit from `src/main.tsx` **and** `tests/`: nothing reachable from the app or
the tests imports these 66 files, so none of them can ever render. Moved here
instead of deleted - the history stays recoverable, and importing one back from this
folder is all it takes to use it again.

Kept in place on purpose: `components/ui/*` (a shadcn component library - unused
primitives are normal) and anything the tests import.

## What went, in plain terms

- **Duplicate / superseded shells:** `EnhancedWorkspaceLayout`, `EnhancedToolbar`,
  `Toolbar`, `TopBar`, `FloatingToolbar`, `WorkspacePage`, `BabylonWorkspace/Panels`,
  `BabylonWorkspace/CategoryToggles` (the live ones are BabylonWorkspace.tsx,
  SimpleWorkspaceTopBar.tsx, LeftPanel.tsx).
- **Simulation gimmicks never wired up:** Quantum*, PerceptualHash/PHash,
  PathTracing, PostProcessingManager, PhysicsManager, WaterShader, WeatherSystem,
  WetMaterialManager, SoundPrivacySimulation, MultiSensoryPreview, NoiseSimulation,
  SunlightAnalysis, SustainabilityCompliancePanel, AccessibilityChecker,
  LocalCodeValidator, FurnitureClearanceChecker, MovementControlChecker.
- **Panels with a live replacement:** PropertyInspector / SelectedMeshInspector (the
  workspace inspector is in uiSegments.tsx), SceneBrowser, ScenarioPanel,
  ScenarioTourPanel, SmartAlternatives, SiteContextGenerator, MaterialPresetSelector,
  MaterialPropertyEditor, ProgressiveLoader, OfflineFallback, NetworkMonitor,
  SessionManager, BarcodeScanner, ARCameraView, GeoWorkspaceArea, FloatingMinimap.
- **Test/dev leftovers:** AIErrorHandler, AIErrorHandlerFixed, ErrorHandlingTestSuite,
  js/futuremanager.js, types/FeatureState.ts, managers/* managers with no caller.
