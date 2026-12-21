export interface ChangedFile {
  path: string;
  /** Git's file mode after the change; 000000 for a deleted file. */
  mode: string;
}

const LINK_MODES = new Map([["120000", "a symbolic link"], ["160000", "another git repo"]]);

const FORBIDDEN_FILES = [
  /(^|\/)\.github\//i,
  /(^|\/)(sonar-project\.properties|\.sonarcloud\.properties|sonarqube\.analysis\.xml)$/i,
  /(^|\/)\.sonar[^/]*\//i,
];

/** Build and CI files can hold SonarQube settings too, next to harmless ones. */
const CONFIG_FILE = /\.(json|ya?ml|properties|xml|gradle|kts|toml|ini|cfg|conf|env)$/i;
const SONAR_SETTING = /\bsonar\.[a-z]|"sonar"\s*:|quality[-_ .]?gate/i;

/** Windows limits a command line to about 32,000 characters. */
const PATHS_PER_DIFF = 50;

async function changesSonarSetting(
  paths: readonly string[],
  diffOf: (paths: string[]) => Promise<string>,
): Promise<boolean> {
  for (let start = 0; start < paths.length; start += PATHS_PER_DIFF) {
    const diff = await diffOf(paths.slice(start, start + PATHS_PER_DIFF));
    const changedLines = diff.split("\n").filter((line) => /^[+-](?!\+\+ |-- )/.test(line));
    if (changedLines.some((line) => SONAR_SETTING.test(line))) {
      return true;
    }
  }
  return false;
}

/** Says why a change may never be committed, or returns undefined if it may. */
export async function findForbiddenChange(
  files: readonly ChangedFile[],
  diffOf: (paths: string[]) => Promise<string>,
): Promise<string | undefined> {
  for (const { path, mode } of files) {
    if (FORBIDDEN_FILES.some((pattern) => pattern.test(path))) {
      return `a forbidden file was changed: ${path}`;
    }
    const link = LINK_MODES.get(mode);
    if (link !== undefined) {
      return `${path} is ${link}, which is not allowed`;
    }
  }
  const configFiles = files.map((file) => file.path).filter((path) => CONFIG_FILE.test(path));
  return (await changesSonarSetting(configFiles, diffOf))
    ? "a SonarQube or quality gate setting was changed"
    : undefined;
}
