import { retryableLazy } from './retryableLazy';

// Lazy load heavy components to reduce initial bundle

export const LazyContourChart = retryableLazy(() =>
  import('./mesh/ContourChart').then(m => ({ default: m.ContourChart }))
);

export const LazyMesh3DViewer = retryableLazy(() =>
  import('./mesh/Mesh3DViewer').then(m => ({ default: m.Mesh3DViewer }))
);


export const LazyProfileView = retryableLazy(() =>
  import('./results/ProfileView').then(m => ({ default: m.ProfileView }))
);

export const LazyProfilesGrid = retryableLazy(() =>
  import('./results/ProfileView').then(m => ({ default: m.ProfilesGrid }))
);

export const LazyResultsTable = retryableLazy(() =>
  import('./results/ResultsTable').then(m => ({ default: m.ResultsTable }))
);

export const LazyDashboard = retryableLazy(() =>
  import('./results/Dashboard').then(m => ({ default: m.Dashboard }))
);

export const LazyBlastCorrelation = retryableLazy(() =>
  import('./results/BlastCorrelation').then(m => ({ default: m.BlastCorrelation }))
);

export const LazyBlastWorkspace = retryableLazy(() =>
  import('./results/BlastWorkspace').then(m => ({ default: m.BlastWorkspace }))
);

export const LazyBenchEditor = retryableLazy(() =>
  import('./analysis/BenchEditor').then(m => ({ default: m.BenchEditor }))
);

export const LazyAIReporter = retryableLazy(() =>
  import('./export/AIReporter').then(m => ({ default: m.AIReporter }))
);
