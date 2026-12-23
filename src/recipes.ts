/*
 * What NightShift must know about a language and its package tool, as plain data. One general piece of code runs every recipe, so a
 * new language is a new entry in here or in the settings file. npm projects have their own code and need no recipe.
 */

/** Reads packages out of the output of a command or out of an answer of a package registry. */
export interface Reader {
  /** `json values`: several JSON values, one after the other. `lines`: one package on each line. */
  as: "json" | "json values" | "lines";
  /** Where the entries are in the JSON, such as "projects.*.frameworks.*.packages". Several places are read one after the other. */
  at?: string[];
  /** The fields of an entry. "" is the key under which it stands. */
  name?: string;
  version?: string;
  /** The version to update to and its date, if the tool itself says them. */
  to?: string;
  date?: string;
  /** Leaves out an entry in which one of these fields is true or not empty. With "!" before it, one in which the field is false. */
  skip?: string[];
  /** The forms of a line, such as "{name}=={version}". "{rest}" is anything at the end. */
  lines?: string[];
  /** A line that starts with this is no package and is not told about. */
  comment?: string;
}

export interface Listing extends Reader {
  /** Runs in the folder of the package files. */
  command: string[];
}

/** One language with one package tool. `{name}`, `{version}` and `{cache}` stand for the package, its new version and the run's own cache folder. */
export interface Recipe {
  /** As GitHub writes them. */
  languages: string[];
  /** What a reader calls the package tool. */
  tool: string;
  /** The names of the package files. A `*` stands for any part of a name. A folder with the first one is a project of its own. */
  files: string[];
  /** Whether such a project also holds the ones in the folders below it. */
  takesSubfolders: boolean;
  /** Programs that the container must have. */
  programs: string[];
  /** Installs the packages for a test. Empty if the test command does that. */
  install: string[];
  test: string[];
  /** The files that the tests cover, from the top of the repo, such as "app/**". Without them nothing is merged alone. */
  covers: string[];
  /** Variables for every command, for example for the caches. */
  variables: Record<string, string>;
  /** Folders in which the tools put their results. What changes in them does not count. */
  buildFolders: string[];
  /** Which packages the project asks for itself. Without it there are no updates. */
  list?: Listing;
  /** Whether `list` and `inUse` need the installed packages. */
  listsAfterInstall?: boolean;
  /** Which versions the project uses, if `list` does not say that after an update. */
  inUse?: Listing;
  /** The address of the registry's answer about one package, with every version and its date. */
  releases?: Reader & { address: string };
  /** Makes one update: with commands, or by changing the one line of a file that names the old version. */
  update?: { commands: string[][] } | { file: string; line: string };
}

const JAVA = { languages: ["Java", "Kotlin"], takesSubfolders: true, install: [], covers: [] };

export const BUILT_IN: Readonly<Record<string, Recipe>> = {
  python: {
    languages: ["Python"], tool: "pip", files: ["requirements.txt"], takesSubfolders: false, programs: ["python"],
    install: ["python", "-m", "pip", "install", "--user", "--no-warn-script-location", "-r", "requirements.txt"],
    test: ["python", "-m", "pytest"],
    covers: [],
    variables: {
      PYTHONUSERBASE: "{cache}/python", PIP_CACHE_DIR: "{cache}/pip", PIP_NO_INPUT: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1", PIP_BREAK_SYSTEM_PACKAGES: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
    buildFolders: ["__pycache__"],
    list: { command: ["cat", "--", "requirements.txt"], as: "lines", lines: ["{name}=={version}"], comment: "#" },
    releases: { address: "https://pypi.org/pypi/{name}/json", as: "json", at: ["releases"], version: "", date: "0.upload_time_iso_8601", skip: ["0.yanked"] },
    update: { file: "requirements.txt", line: "{name}=={version}" },
  },
  go: {
    languages: ["Go"], tool: "Go modules", files: ["go.mod", "go.sum"], takesSubfolders: false, programs: ["go"],
    install: ["go", "mod", "download"],
    test: ["go", "test", "./..."],
    covers: [],
    // Go makes its folder of packages read-only, unless it is told not to. Then it could not be removed.
    variables: { GOPATH: "{cache}/go", GOCACHE: "{cache}/go-build", GOFLAGS: "-modcacherw" },
    buildFolders: [],
    list: {
      command: ["go", "list", "-m", "-u", "-json", "all"], as: "json values", name: "Path", version: "Version", to: "Update.Version", date: "Update.Time",
      skip: ["Main", "Indirect", "Replace"],
    },
    update: { commands: [["go", "get", "{name}@v{version}"], ["go", "mod", "tidy"]] },
  },
  rust: {
    languages: ["Rust"], tool: "Cargo", files: ["Cargo.toml", "Cargo.lock"], takesSubfolders: true, programs: ["cargo"],
    install: ["cargo", "fetch", "--locked"],
    test: ["cargo", "test", "--locked"],
    covers: [],
    variables: { CARGO_HOME: "{cache}/cargo", CARGO_TARGET_DIR: "{cache}/target" },
    buildFolders: ["target"],
    list: {
      command: ["cargo", "tree", "--locked", "--workspace", "--depth", "1", "--prefix", "none", "--edges", "normal,build,dev"], as: "lines",
      lines: ["{name} v{version}", "{name} v{version} (*)", "{name} v{version} (proc-macro)", "{name} v{version} (proc-macro) (*)"], comment: "[",
    },
    releases: { address: "https://crates.io/api/v1/crates/{name}/versions", as: "json", at: ["versions"], version: "num", date: "created_at", skip: ["yanked"] },
    update: { commands: [["cargo", "update", "--package", "{name}", "--precise", "{version}"]] },
  },
  php: {
    languages: ["PHP"], tool: "Composer", files: ["composer.json", "composer.lock"], takesSubfolders: false, programs: ["php", "composer"],
    install: ["composer", "install", "--no-interaction", "--no-progress", "--no-scripts", "--no-plugins"],
    test: ["vendor/bin/phpunit"],
    covers: [],
    variables: { COMPOSER_HOME: "{cache}/composer", COMPOSER_CACHE_DIR: "{cache}/composer/cache" },
    buildFolders: ["vendor"],
    list: {
      command: ["composer", "show", "--locked", "--direct", "--format=json", "--no-interaction", "--no-plugins"], as: "json", at: ["locked", "installed"],
      name: "name", version: "version",
    },
    releases: { address: "https://repo.packagist.org/p2/{name}.json", as: "json", at: ["packages.*"], version: "version", date: "time" },
    update: { commands: [["composer", "update", "{name}", "--with", "{name}:{version}", "--no-install", "--no-interaction", "--no-progress", "--no-scripts", "--no-plugins"]] },
  },
  ruby: {
    languages: ["Ruby"], tool: "Bundler", files: ["Gemfile", "Gemfile.lock"], takesSubfolders: false, programs: ["ruby", "bundle"],
    install: ["bundle", "install"],
    test: ["bundle", "exec", "rspec"],
    covers: [],
    variables: { BUNDLE_PATH: "{cache}/bundle", BUNDLE_APP_CONFIG: "{cache}/bundle-config", BUNDLE_USER_HOME: "{cache}/bundle-home" },
    buildFolders: [],
    list: {
      command: ["bundle", "outdated", "--only-explicit", "--parseable"], as: "lines",
      lines: ["{name} (newest {newest}, installed {version}, requested {rest}", "{name} (newest {newest}, installed {version})"],
    },
    listsAfterInstall: true,
    inUse: { command: ["cat", "--", "Gemfile.lock"], as: "lines", lines: ["{name} ({version})"] },
    releases: { address: "https://rubygems.org/api/v1/versions/{name}.json", as: "json", version: "number", date: "created_at", skip: ["prerelease"] },
    update: { commands: [["bundle", "lock", "--update", "{name}", "--conservative"]] },
  },
  csharp: {
    languages: ["C#"], tool: "NuGet", files: ["*.csproj", "packages.lock.json"], takesSubfolders: false, programs: ["dotnet"],
    install: ["dotnet", "restore"],
    test: ["dotnet", "test"],
    covers: [],
    variables: { DOTNET_CLI_HOME: "{cache}/dotnet", NUGET_PACKAGES: "{cache}/nuget", DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" },
    buildFolders: ["bin", "obj"],
    list: {
      command: ["dotnet", "list", "package", "--format", "json"], as: "json", at: ["projects.*.frameworks.*.topLevelPackages.*"], name: "id", version: "resolvedVersion",
    },
    listsAfterInstall: true,
    releases: {
      address: "https://api.nuget.org/v3/registration5-semver1/{lowername}/index.json", as: "json", at: ["items.*.items.*"], version: "catalogEntry.version", date: "catalogEntry.published",
      skip: ["!catalogEntry.listed"],
    },
    update: { commands: [["dotnet", "add", "package", "{name}", "--version", "{version}"]] },
  },
  maven: {
    ...JAVA, tool: "Maven", files: ["pom.xml"], programs: ["mvn"], test: ["mvn", "-B", "test"], variables: { MAVEN_OPTS: "-Dmaven.repo.local={cache}/maven" }, buildFolders: ["target"],
  },
  gradle: {
    ...JAVA, tool: "Gradle", files: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.lockfile"], programs: ["java"],
    test: ["sh", "./gradlew", "--no-daemon", "test"], variables: { GRADLE_USER_HOME: "{cache}/gradle" }, buildFolders: ["build", ".gradle"],
  },
};

/** The languages with NightShift's own npm code. */
const NPM_LANGUAGES = ["TypeScript", "JavaScript"];

export type Recipes = Readonly<Record<string, Recipe>>;

const NEEDED = ["languages", "tool", "files", "test"] as const;
/** What a recipe from the settings file may leave out. */
const EMPTY = { takesSubfolders: false, programs: [], install: [], covers: [], variables: {}, buildFolders: [] };

const isText = (value: unknown): value is string => typeof value === "string" && value !== "" && !/\p{Cc}/u.test(value);
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every(isText);
const isCommand = (value: unknown): boolean => isTexts(value) && (value as string[]).length > 0 && !(value as string[])[0]!.startsWith("-");
const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const hasOnly = (value: Record<string, unknown>, names: readonly string[]): boolean => Object.keys(value).every((name) => names.includes(name));

const READER_FIELDS = ["as", "at", "name", "version", "to", "date", "skip", "lines", "comment"];

function isReader(value: unknown, more: readonly string[]): boolean {
  const reader = objectOf(value);
  if (reader === undefined || !hasOnly(reader, [...READER_FIELDS, ...more]) || !["json", "json values", "lines"].includes(reader["as"] as string)) {
    return false;
  }
  const isFine = ["name", "version", "to", "date", "comment"].every((name) => reader[name] === undefined || typeof reader[name] === "string")
    && ["at", "skip", "lines"].every((name) => reader[name] === undefined || isTexts(reader[name]));
  return isFine && (reader["as"] === "lines" ? isTexts(reader["lines"]) && reader["lines"] !== undefined : reader["version"] !== undefined);
}

const isListing = (value: unknown): boolean => isReader(value, ["command"]) && isCommand((value as Listing).command);

function isUpdate(value: unknown): boolean {
  const update = objectOf(value);
  if (update === undefined) {
    return false;
  }
  return update["commands"] === undefined
    ? hasOnly(update, ["file", "line"]) && isText(update["file"]) && isText(update["line"])
    : hasOnly(update, ["commands"]) && Array.isArray(update["commands"]) && update["commands"].length > 0 && update["commands"].every(isCommand);
}

const isFileName = (name: string): boolean => !/[/\\]/.test(name);

/** What each field must be, in words, and whether a value is that. */
const FIELDS: Record<keyof Recipe, [must: string, fits: (value: unknown) => boolean]> = {
  languages: ["a list of language names as GitHub writes them", (value) => isTexts(value) && (value as string[]).length > 0],
  tool: ["the name of the package tool", isText],
  files: ["a list of file names without folders", (value) => isTexts(value) && (value as string[]).length > 0 && (value as string[]).every(isFileName)],
  takesSubfolders: ["true or false", (value) => typeof value === "boolean"],
  programs: ["a list of program names", (value) => isTexts(value) && (value as string[]).every((name) => /^[\w.+-]+$/.test(name) && !name.startsWith("-"))],
  install: ["a command as a list of words, or an empty list", (value) => isTexts(value) && ((value as string[]).length === 0 || isCommand(value))],
  test: ["a command as a list of words", isCommand],
  covers: ['a list of files such as "app/**"', isTexts],
  variables: ["names of variables with a text for each", (value) => {
    const variables = objectOf(value);
    return variables !== undefined && Object.entries(variables).every(([name, text]) => /^[A-Za-z_]\w*$/.test(name) && isText(text));
  }],
  buildFolders: ["a list of folder names", (value) => isTexts(value) && (value as string[]).every(isFileName)],
  list: ["a command with how to read its output", isListing],
  listsAfterInstall: ["true or false", (value) => typeof value === "boolean"],
  inUse: ["a command with how to read its output", isListing],
  releases: ['an "address" that starts with https:// and holds {name} or {lowername}, with how to read the answer', (value) => {
    const address = objectOf(value)?.["address"];
    return isReader(value, ["address"]) && isText(address) && address.startsWith("https://") && /\{(?:lower)?name\}/.test(address);
  }],
  update: ['"commands", or a "file" and the "line" in it that names a package', isUpdate],
};

/** What is wrong with the `recipes` of a settings file. */
export function problemsInRecipes(value: unknown): string[] {
  const given = objectOf(value);
  if (given === undefined) {
    return ['"recipes" must be an object with one recipe for each name'];
  }
  return Object.entries(given).flatMap(([id, fields]) => {
    const recipe = objectOf(fields);
    if (!/^[a-z][a-z0-9]{0,30}$/.test(id) || id === "npm" || recipe === undefined) {
      return [`"recipes" has ${JSON.stringify(id)}, but each recipe needs a name of small letters and digits, other than npm, and its fields`];
    }
    const missing = Object.hasOwn(BUILT_IN, id) ? [] : NEEDED.filter((name) => recipe[name] === undefined);
    return [
      ...missing.map((name) => `the recipe "${id}" needs "${name}"`),
      ...Object.entries(recipe).flatMap(([name, field]) => {
        const known = Object.hasOwn(FIELDS, name) ? FIELDS[name as keyof Recipe] : undefined;
        if (known === undefined) {
          return [`the recipe "${id}" has "${name}", which is no field of a recipe`];
        }
        return known[1](field) ? [] : [`"${name}" of the recipe "${id}" must be ${known[0]}`];
      }),
    ];
  });
}

/** The built-in recipes with everything that the settings file changes in them or adds. */
export function recipesWith(changes: Readonly<Record<string, Partial<Recipe>>>): Recipes {
  const own = Object.entries(changes).map(([id, fields]): [string, Recipe] =>
    [id, { ...EMPTY, ...(Object.hasOwn(BUILT_IN, id) ? BUILT_IN[id] : {}), ...fields } as Recipe]);
  return { ...BUILT_IN, ...Object.fromEntries(own) };
}

const same = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();

/** Every name that `languages` in the settings may hold. */
export const possibleNames = (recipes: Recipes): string[] =>
  [...new Set([...NPM_LANGUAGES, ...Object.values(recipes).flatMap(({ languages }) => languages), ...Object.keys(recipes)].map((name) => name.toLowerCase()))].toSorted((one, other) => Number(one > other) - Number(one < other));

export const hasNpmLanguage = (languages: readonly string[]): boolean => languages.some((name) => NPM_LANGUAGES.some((one) => same(one, name)));

/** The recipes for these languages, each by its own name or by the name of a language. */
export const recipesFor = (languages: readonly string[], recipes: Recipes): [id: string, recipe: Recipe][] =>
  Object.entries(recipes).filter(([id, recipe]) => languages.some((name) => same(name, id) || recipe.languages.some((one) => same(one, name))));
