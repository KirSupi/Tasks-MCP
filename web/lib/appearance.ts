const appearanceKey = 'tasks-mcp.appearance';

export function setWorkspaceTheme(theme: 'light' | 'dark') {
  const { dataset } = document.documentElement;
  dataset.theme = theme;
  const { style, density, accent } = dataset;
  try {
    localStorage.setItem(appearanceKey, JSON.stringify({ theme, style, density, accent }));
  } catch {
    // Keep the live choice when storage is unavailable.
  }
}
