import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {applyFixes} from 'markdownlint';
import {lint, readConfig} from 'markdownlint/sync';

const repo = path.resolve(import.meta.dirname, '..');
const cliPath = path.join(repo, 'markdownlint.js');
const cli2Path = path.join(repo, '.walkdeps', 'node_modules', 'markdownlint-cli2', 'markdownlint-cli2-bin.mjs');
const require = createRequire(path.join(repo, 'package.json'));
const rows = [];
const details = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdlcli-walk-'));
const isolatedHome = path.join(tmp, 'home');
fs.mkdirSync(isolatedHome, {recursive: true});

function markdownItFactory() {
  return require('markdown-it')({html: true});
}

function jsoncParse(text) {
  const {parse, printParseErrorCode} = require('jsonc-parser');
  const errors = [];
  const result = parse(text, errors, {allowTrailingComma: true});
  if (errors.length > 0) {
    const aggregate = errors.map(error => `${printParseErrorCode(error.error)} (offset ${error.offset}, length ${error.length})`).join(', ');
    throw new Error(`Unable to parse JSON(C) content, ${aggregate}`);
  }

  return result;
}

function yamlParse(text) {
  return require('js-yaml').load(text);
}

function tomlParse(text) {
  return require('smol-toml').parse(text);
}

const configParsers = [jsoncParse, tomlParse, yamlParse];

function normFile(file) {
  return file.replaceAll('\\', '/').replace(/^\.\//v, '');
}

function cleanText(text) {
  return String(text).replaceAll(repo, '<repo>').replaceAll(tmp, '<tmp>').replaceAll('\\', '/');
}

function run(command, args, options = {}) {
  const env = {
    ...process.env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: isolatedHome,
    ...options.env,
  };
  const result = spawnSync(command, args, {
    cwd: options.cwd || repo,
    input: options.input,
    env,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  return {
    code: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? String(result.error) : '',
  };
}

function cli(args, options = {}) {
  return run(process.execPath, [cliPath, ...args], options);
}

function cli2(args, options = {}) {
  if (!fs.existsSync(cli2Path)) {
    return {code: null, stdout: '', stderr: 'markdownlint-cli2 not installed', error: 'missing'};
  }

  return run(process.execPath, [cli2Path, ...args], options);
}

function note(name, status, judge, detail) {
  rows.push({name, status, judge, detail: cleanText(detail)});
}

function check(name, ok, judge, detail) {
  note(name, ok ? 'OK' : 'DIFF', judge, detail);
}

function observe(name, judge, detail) {
  note(name, 'OBSERVE', judge, detail);
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text, 'utf8');
}

function inCwd(cwd, callback) {
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    return callback();
  } finally {
    process.chdir(previous);
  }
}

function canonicalErrors(errors) {
  return errors.map(error => ({
    lineNumber: error.lineNumber,
    ruleNames: error.ruleNames.join('/'),
    ruleDescription: error.ruleDescription,
    errorDetail: error.errorDetail || null,
    errorContext: error.errorContext || null,
    severity: error.severity,
    errorRange: error.errorRange || null,
  })).sort((a, b) => a.lineNumber - b.lineNumber || a.ruleNames.localeCompare(b.ruleNames) || a.ruleDescription.localeCompare(b.ruleDescription));
}

function canonicalDirectMap(result) {
  const map = new Map();
  for (const [file, errors] of Object.entries(result)) {
    if (errors.length > 0) {
      map.set(normFile(file), canonicalErrors(errors));
    }
  }

  return map;
}

function canonicalCliRows(jsonRows) {
  const map = new Map();
  for (const row of jsonRows) {
    const file = normFile(row.fileName);
    if (!map.has(file)) {
      map.set(file, []);
    }

    map.get(file).push({
      lineNumber: row.lineNumber,
      ruleNames: row.ruleNames.join('/'),
      ruleDescription: row.ruleDescription,
      errorDetail: row.errorDetail || null,
      errorContext: row.errorContext || null,
      severity: row.severity,
      errorRange: row.errorRange || null,
    });
  }

  for (const errors of map.values()) {
    errors.sort((a, b) => a.lineNumber - b.lineNumber || a.ruleNames.localeCompare(b.ruleNames) || a.ruleDescription.localeCompare(b.ruleDescription));
  }

  return map;
}

function compareMaps(expected, actual) {
  const problems = [];
  const keys = new Set([...expected.keys(), ...actual.keys()]);
  for (const key of keys) {
    const before = expected.get(key);
    const after = actual.get(key);
    if (!before) {
      problems.push({file: key, kind: 'actual-only', actual: after?.slice(0, 2)});
    } else if (!after) {
      problems.push({file: key, kind: 'expected-only', expected: before.slice(0, 2)});
    } else if (JSON.stringify(before) !== JSON.stringify(after)) {
      problems.push({file: key, kind: 'different', expected: before.slice(0, 2), actual: after.slice(0, 2)});
    }
  }

  return problems;
}

function parseCliJson(result) {
  if (!result.stderr.trim()) {
    return [];
  }

  try {
    return JSON.parse(result.stderr);
  } catch (error) {
    throw new Error(`CLI JSON did not parse: ${error.message}; stderr start ${result.stderr.slice(0, 300)}`);
  }
}

function stderrLintFiles(stderr) {
  return [...new Set(stderr.split(/\r?\n/v).filter(line => line.includes(' error ') || line.includes(' warning ')).map(line => normFile(line.split(/:\d+(?::\d+)?\s/v)[0])).sort())];
}

function countLinesForFile(stderr, file) {
  const normalized = normFile(file);
  return stderr.split(/\r?\n/v).filter(line => normFile(line).startsWith(normalized + ':')).length;
}

let seed = 0xC0FFEE;
function random() {
  seed = (seed + 0x6D2B79F5) | 0;
  let value = seed;
  value = Math.imul(value ^ (value >>> 15), value | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
}

function randomInt(limit) {
  return Math.floor(random() * limit);
}

function randomMarkdown(index) {
  const pieces = [];
  const choice = randomInt(5);
  if (choice !== 0) {
    pieces.push(choice === 1 ? `#Heading ${index}` : `# Heading ${index}`);
  } else {
    pieces.push(`plain first line ${index}`);
  }

  const count = 2 + randomInt(8);
  for (let line = 0; line < count; line++) {
    switch (randomInt(12)) {
      case 0:
        pieces.push('');
        pieces.push('');
        break;
      case 1:
        pieces.push('trailing spaces  ');
        break;
      case 2:
        pieces.push('https://example.com/bare');
        break;
      case 3:
        pieces.push('[empty]()');
        break;
      case 4:
        pieces.push('\thard tab');
        break;
      case 5:
        pieces.push('wide characters 漢字🙂 and combining e\u0301');
        break;
      case 6:
        pieces.push('x'.repeat(100 + randomInt(3000)));
        break;
      case 7:
        pieces.push('##Subheading');
        break;
      case 8:
        pieces.push('text with é ø 中 😀普通 characters');
        break;
      default:
        pieces.push(`ordinary text ${index} ${line}`);
        break;
    }
  }

  const newline = randomInt(5) === 0 ? '\r\n' : '\n';
  let text = pieces.join(newline);
  if (randomInt(4) !== 0) {
    text += newline;
  }

  if (randomInt(20) === 0) {
    text = '\uFEFF' + text;
  }

  return text;
}

function directForFiles(cwd, files, config = {default: true}) {
  return inCwd(cwd, () => lint({
    markdownItFactory,
    config,
    files,
  }));
}

function randomComparison(osName) {
  const root = path.join(tmp, 'random');
  const casesRoot = path.join(root, 'cases');
  const files = [];
  for (let index = 0; index < 5000; index++) {
    const relative = `cases/case${String(index % 100).padStart(3, '0')}/doc${index}.md`;
    write(path.join(root, relative), randomMarkdown(index));
    files.push(relative);
  }

  const direct = canonicalDirectMap(directForFiles(root, files));
  const actual = cli(['--json', 'cases/**/*.md'], {cwd: root});
  let problems = [];
  let parseError = '';
  try {
    problems = compareMaps(direct, canonicalCliRows(parseCliJson(actual)));
  } catch (error) {
    parseError = error.message;
  }

  const expectedHasErrors = [...direct.values()].some(errors => errors.some(error => error.severity === 'error'));
  check('5000 seeded random files match markdownlint library', parseError === '' && actual.code === (expectedHasErrors ? 1 : 0) && problems.length === 0, 'markdownlint library, fixed seed 0xC0FFEE', `os=${osName}; cliExit=${actual.code}; expectedFilesWithErrors=${direct.size}; parseError=${parseError}; mismatches=${problems.length}; first=${JSON.stringify(problems.slice(0, 2))}`);

  let stdinFailures = 0;
  let stdinFirst = '';
  for (let index = 0; index < 120; index++) {
    const input = randomMarkdown(10000 + index);
    const directStdin = lint({
      markdownItFactory,
      config: {default: true},
      strings: {stdin: input},
    }).stdin;
    const result = cli(['--json', '--stdin'], {cwd: root, input});
    try {
      const rowsForStdin = parseCliJson(result);
      const expected = canonicalErrors(directStdin);
      const actualRows = canonicalErrors(rowsForStdin);
      if (JSON.stringify(expected) !== JSON.stringify(actualRows)) {
        stdinFailures++;
        stdinFirst ||= JSON.stringify({index, expected: expected.slice(0, 2), actual: actualRows.slice(0, 2)});
      }
    } catch (error) {
      stdinFailures++;
      stdinFirst ||= error.message;
    }
  }

  check('120 seeded random stdin documents match markdownlint library', stdinFailures === 0, 'markdownlint library, fixed seed continued', `failures=${stdinFailures}; first=${stdinFirst}`);
}

function configWalk() {
  const root = path.join(tmp, 'config');
  const target = '# Heading!\n';
  const formats = [
    ['json', 'config.json', '{"default":true,"MD026":false}\n', false],
    ['jsonc', 'config.jsonc', '// comment\n{"default":true,"MD026":false,}\n', false],
    ['yaml', 'config.yaml', 'default: true\nMD026: false\n', false],
    ['toml', 'config.toml', 'default = true\nMD026 = false\n', false],
    ['cjs', 'config.cjs', 'module.exports = {"default":true,"MD026":false};\n', true],
  ];
  for (const [name, fileName, text, isJs] of formats) {
    const dir = path.join(root, name);
    write(path.join(dir, 'target.md'), target);
    const configFile = path.join(dir, fileName);
    write(configFile, text);
    const result = cli(['--config', fileName, 'target.md'], {cwd: dir});
    let directError = '';
    let directCount = -1;
    try {
      const config = isJs ? createRequire(configFile)(configFile) : readConfig(configFile, configParsers);
      directCount = inCwd(dir, () => lint({markdownItFactory, config, files: ['target.md']})['target.md'].length);
    } catch (error) {
      directError = error.message;
    }

    check(`--config ${name} is applied`, result.code === 0 && result.stderr === '', 'README example and markdownlint library', `exit=${result.code}; stderr=${result.stderr}; directErrors=${directCount}; directError=${directError}`);
  }

  const extendsRoot = path.join(root, 'extends');
  write(path.join(extendsRoot, 'configs', 'base.json'), '{"default":true,"MD026":false}\n');
  write(path.join(extendsRoot, 'configs', 'child', 'child.json'), '{"extends":"../base.json"}\n');
  write(path.join(extendsRoot, 'target.md'), target);
  const extendsResult = cli(['--config', 'configs/child/child.json', 'target.md'], {cwd: extendsRoot});
  let extendsDirect = 'not read';
  try {
    const config = readConfig(path.join(extendsRoot, 'configs', 'child', 'child.json'));
    extendsDirect = JSON.stringify(config);
  } catch (error) {
    extendsDirect = `error ${error.message}`;
  }

  check('--config extends a relative base', extendsResult.code === 0 && extendsResult.stderr === '', 'markdownlint readConfig documentation', `exit=${extendsResult.code}; stderr=${extendsResult.stderr}; readConfig=${extendsDirect}`);

  const autoRoot = path.join(root, 'auto');
  write(path.join(autoRoot, '.markdownlint.json'), '{"default":true,"MD026":false}\n');
  write(path.join(autoRoot, 'target.md'), target);
  const autoResult = cli(['target.md'], {cwd: autoRoot});
  check('.markdownlint.json in cwd is used', autoResult.code === 0 && autoResult.stderr === '', 'README configuration section and project tests', `exit=${autoResult.code}; stderr=${autoResult.stderr}`);

  const rcRoot = path.join(root, 'rcparent');
  write(path.join(rcRoot, '.markdownlintrc'), '{"default":true,"MD026":false}\n');
  write(path.join(rcRoot, 'child', 'target.md'), target);
  const rcResult = cli(['target.md'], {cwd: path.join(rcRoot, 'child')});
  check('.markdownlintrc in a parent is used', rcResult.code === 0 && rcResult.stderr === '', 'run-con standards linked from README', `exit=${rcResult.code}; stderr=${rcResult.stderr}`);

  const parentRoot = path.join(root, 'parent');
  write(path.join(parentRoot, '.markdownlint.json'), '{"default":true,"MD026":false}\n');
  write(path.join(parentRoot, 'child', 'target.md'), target);
  const parentResult = cli(['target.md'], {cwd: path.join(parentRoot, 'child')});
  observe('.markdownlint.json in a parent without .markdownlintrc', 'README says first matching file in current folder; cli2 uses parent directories', `exit=${parentResult.code}; stderr=${parentResult.stderr}`);

  const emptyRoot = path.join(root, 'empty');
  write(path.join(emptyRoot, 'empty.yaml'), '');
  write(path.join(emptyRoot, 'target.md'), target);
  const emptyResult = cli(['--config', 'empty.yaml', 'target.md'], {cwd: emptyRoot});
  observe('empty YAML configuration file', 'border case compared with parser behavior', `exit=${emptyResult.code}; stderr=${emptyResult.stderr}`);

  const numericRoot = path.join(root, 'numeric-borders');
  write(path.join(numericRoot, 'target.md'), '# 123456789\n');
  const numericDetails = [];
  for (const lineLength of [0, 1, -1, 9007199254740991]) {
    write(path.join(numericRoot, 'config.json'), JSON.stringify({default: false, MD013: {line_length: lineLength}}));
    const result = cli(['--json', '--config', 'config.json', 'target.md'], {cwd: numericRoot});
    let same = false;
    let why = '';
    try {
      const config = readConfig(path.join(numericRoot, 'config.json'), configParsers);
      const direct = inCwd(numericRoot, () => lint({markdownItFactory, config, files: ['target.md']})['target.md']);
      same = JSON.stringify(canonicalErrors(direct)) === JSON.stringify(canonicalErrors(parseCliJson(result)));
    } catch (error) {
      why = error.message;
    }

    numericDetails.push(`${lineLength}:${same ? 'same' : 'different'}:${result.code}:${why}`);
  }

  check('numeric line-length borders match markdownlint library', numericDetails.every(item => item.includes(':same:')), 'markdownlint library with the same JSON configuration', numericDetails.join('; '));

  const iniRoot = path.join(root, 'ini');
  write(path.join(iniRoot, 'target.md'), '# Heading!\n');
  write(path.join(iniRoot, '.markdownlintrc'), 'default = true\nMD026 = false\n');
  const iniBoolean = cli(['target.md'], {cwd: iniRoot});
  observe('INI .markdownlintrc boolean false', 'README documents INI; run-con documentation warns that values are strings', `exit=${iniBoolean.code}; stderr=${iniBoolean.stderr}`);
  write(path.join(iniRoot, '.markdownlintrc'), '[MD013]\nline_length = 3\n');
  write(path.join(iniRoot, 'target.md'), '# one two three four\n');
  const iniNumber = cli(['target.md'], {cwd: iniRoot});
  observe('INI .markdownlintrc numeric option', 'README documents INI; closed issue 74 concerned numeric strings', `exit=${iniNumber.code}; stderr=${iniNumber.stderr}`);
}

function enableDisableWalk() {
  const root = path.join(tmp, 'enable-disable');
  write(path.join(root, 'target.md'), 'plain first line\ntext\n');
  write(path.join(root, 'false.yml'), 'default: false\n');
  const enable = cli(['--enable', 'MD041', '--config', 'false.yml', 'target.md'], {cwd: root});
  check('--enable enables a disabled rule', enable.code === 1 && enable.stderr.includes('MD041'), 'README and markdownlint rule aliases', `exit=${enable.code}; stderr=${enable.stderr}`);
  const alias = cli(['--enable', 'first-line-heading', '--config', 'false.yml', 'target.md'], {cwd: root});
  check('--enable accepts a rule alias', alias.code === 1 && alias.stderr.includes('MD041'), 'markdownlint aliases', `exit=${alias.code}; stderr=${alias.stderr}`);
  const both = cli(['--disable', 'MD041', '--enable', 'MD041', '--config', 'false.yml', 'target.md'], {cwd: root});
  check('--disable overrides --enable', both.code === 0 && both.stderr === '', 'README enable and disable rule', `exit=${both.code}; stderr=${both.stderr}`);
  const lower = cli(['--enable', 'md041', '--config', 'false.yml', 'target.md'], {cwd: root});
  observe('--enable with lowercase rule name', 'ordinary spelling variant, not explicitly documented', `exit=${lower.code}; stderr=${lower.stderr}`);
}

function ignoreWalk() {
  const root = path.join(tmp, 'ignores');
  const files = ['root.md', 'sub/a.md', 'sub/nested/b.md', 'skip/c.md', '.hidden/h.md', '.file.md'];
  for (const file of files) {
    write(path.join(root, file), '# Heading!\n');
  }

  write(path.join(root, '.markdownlintignore'), 'skip/\nsub/nested/\n');
  const base = cli(['.'], {cwd: root});
  check('.markdownlintignore ignores folders', JSON.stringify(stderrLintFiles(base.stderr)) === JSON.stringify(['root.md', 'sub/a.md']), 'gitignore rules linked from README', `exit=${base.code}; files=${JSON.stringify(stderrLintFiles(base.stderr))}; stderr=${base.stderr}`);
  const dot = cli(['--dot', '.'], {cwd: root});
  check('--dot includes dot folders and files', ['.file.md', '.hidden/h.md', 'root.md', 'sub/a.md'].every(file => stderrLintFiles(dot.stderr).includes(file)), 'README --dot description', `exit=${dot.code}; files=${JSON.stringify(stderrLintFiles(dot.stderr))}`);
  const ignoreDir = cli(['.', '--ignore', 'sub'], {cwd: root});
  check('--ignore directory removes its files', JSON.stringify(stderrLintFiles(ignoreDir.stderr)) === JSON.stringify(['root.md']), 'README --ignore directory form', `exit=${ignoreDir.code}; files=${JSON.stringify(stderrLintFiles(ignoreDir.stderr))}; stderr=${ignoreDir.stderr}`);
  const ignoreGlobFile = cli(['.', '--ignore', '**/a.md'], {cwd: root});
  check('--ignore glob removes matching files', JSON.stringify(stderrLintFiles(ignoreGlobFile.stderr)) === JSON.stringify(['root.md']), 'README --ignore glob form', `exit=${ignoreGlobFile.code}; files=${JSON.stringify(stderrLintFiles(ignoreGlobFile.stderr))}; stderr=${ignoreGlobFile.stderr}`);
  const ignoreGlobDirectory = cli(['.', '--ignore', '**/sub'], {cwd: root});
  observe('--ignore glob that ends at a directory', 'README says file|directory|glob but does not define directory glob expansion; open pull requests touch ignore traversal', `exit=${ignoreGlobDirectory.code}; files=${JSON.stringify(stderrLintFiles(ignoreGlobDirectory.stderr))}; stderr=${ignoreGlobDirectory.stderr}`);

  write(path.join(root, 'config', 'ign'), 'skip/\n');
  const ignorePath = cli(['.', '--ignore-path', 'config/ign'], {cwd: root});
  observe('--ignore-path patterns from a file in a subdirectory', 'gitignore rules normally resolve patterns beside the ignore file; README does not say which base is intended', `exit=${ignorePath.code}; files=${JSON.stringify(stderrLintFiles(ignorePath.stderr))}; stderr=${ignorePath.stderr}`);

  const crlfRoot = path.join(tmp, 'ignore-crlf');
  write(path.join(crlfRoot, 'a.md'), '# Heading!\n');
  fs.writeFileSync(path.join(crlfRoot, '.markdownlintignore'), 'a.md\r\n', 'utf8');
  const crlf = cli(['a.md'], {cwd: crlfRoot});
  check('.markdownlintignore with CRLF lines', crlf.code === 0 && crlf.stderr.trim() === 'No matching files found', 'gitignore files commonly have CRLF on Windows', `exit=${crlf.code}; stderr=${crlf.stderr}`);
}

function outputWalk() {
  const root = path.join(tmp, 'output');
  write(path.join(root, 'bad.md'), '# Heading!\n');
  const quiet = cli(['--quiet', 'bad.md'], {cwd: root});
  check('--quiet suppresses lint output', quiet.code === 1 && quiet.stdout === '' && quiet.stderr === '', 'README --quiet and exit codes', `exit=${quiet.code}; stdout=${quiet.stdout}; stderr=${quiet.stderr}`);
  const outputFile = path.join(root, 'result.json');
  const output = cli(['--json', '--output', 'result.json', 'bad.md'], {cwd: root});
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
  } catch {
    parsed = null;
  }

  check('--output writes JSON and no console output', output.code === 1 && output.stdout === '' && output.stderr === '' && Array.isArray(parsed) && parsed.length === 1, 'README --output and --json', `exit=${output.code}; stdout=${output.stdout}; stderr=${output.stderr}; jsonRows=${Array.isArray(parsed) ? parsed.length : 'bad'}`);
  const badOutput = cli(['--stdin', '--output', 'missing-dir/result.txt'], {cwd: root, input: ''});
  check('unwritable --output exits 2', badOutput.code === 2, 'README exit code table', `exit=${badOutput.code}; stderr=${badOutput.stderr}`);
}

function duplicateWalk() {
  const root = path.join(tmp, 'duplicates');
  write(path.join(root, 'dup.md'), '# Heading!\n');
  for (const [name, args] of [
    ['same relative path twice', ['dup.md', 'dup.md']],
    ['relative and dot-relative path', ['dup.md', './dup.md']],
    ['relative and absolute path', ['dup.md', path.join(root, 'dup.md')]],
  ]) {
    const result = cli(args, {cwd: root});
    const direct = canonicalDirectMap(directForFiles(root, args));
    const directCount = [...direct.values()].reduce((sum, errors) => sum + errors.length, 0);
    observe(`files named twice: ${name}`, 'markdownlint library object keys and markdownlint-cli2 comparison', `exit=${result.code}; cliLines=${result.stderr.split(/\r?\n/v).filter(Boolean).length}; directErrorCount=${directCount}; stderr=${result.stderr}`);
    const other = cli2(['--', ...args], {cwd: root});
    observe(`markdownlint-cli2 duplicate comparison: ${name}`, 'markdownlint-cli2 same files where comparable', `exit=${other.code}; stderr=${other.stderr}; stdout=${other.stdout.slice(0, 500)}`);
  }
}

function symlinkWalk() {
  const root = path.join(tmp, 'symlinks');
  write(path.join(root, 'real', 'real.md'), '# Heading!\n');
  let linked = false;
  try {
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'linkdir'), 'dir');
    fs.symlinkSync(path.join(root, 'real', 'real.md'), path.join(root, 'linkfile.md'), 'file');
    linked = true;
  } catch (error) {
    observe('symbolic links could not be created', 'platform capability', error.message);
  }

  if (linked) {
    for (const [name, args] of [
      ['explicit symlinked directory', ['linkdir']],
      ['glob through symlinked directory', ['linkdir/**/*.md']],
      ['explicit symlinked file', ['linkfile.md']],
    ]) {
      const result = cli(args, {cwd: root});
      observe(name, 'files|directories interface and markdownlint-cli2 comparison', `exit=${result.code}; stdout=${result.stdout}; stderr=${result.stderr}`);
      const other = cli2(args, {cwd: root});
      observe(`markdownlint-cli2 ${name}`, 'independent CLI for the same input shape', `exit=${other.code}; stdout=${other.stdout.slice(0, 500)}; stderr=${other.stderr}`);
    }
  }
}

function fixWalk() {
  const root = path.join(tmp, 'fix');
  const cases = [
    ['lf', '\n', false],
    ['crlf', '\r\n', false],
    ['bom-lf', '\n', true],
    ['bom-crlf', '\r\n', true],
  ];
  for (const [name, newline, bom] of cases) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, {recursive: true});
    const original = `${bom ? '\uFEFF' : ''}# Title${newline}${newline}Text with spaces  ${newline}${newline}${newline}`;
    const file = path.join(dir, 'target.md');
    write(file, original);
    const directBefore = directForFiles(dir, ['target.md']);
    const fixes = directBefore['target.md'].filter(error => error.fixInfo);
    const expectedText = applyFixes(original, fixes);
    write(file, original);
    const result = cli(['--fix', 'target.md'], {cwd: dir});
    const actualText = fs.readFileSync(file, 'utf8');
    const directAfterText = inCwd(dir, () => {
      write(file, expectedText);
      const after = lint({markdownItFactory, config: {default: true}, files: ['target.md']})['target.md'];
      write(file, original);
      return after.length;
    });
    write(file, original);
    const beforeControl = cli(['target.md'], {cwd: dir});
    write(file, original);
    const afterControlResult = cli(['--fix', 'target.md'], {cwd: dir});
    check(`--fix preserves bytes outside fixes for ${name}`, actualText === expectedText, 'markdownlint applyFixes called directly with the same configuration', `firstExit=${result.code}; controlBefore=${beforeControl.stderr.length}; secondExit=${afterControlResult.code}; expectedRemaining=${directAfterText}; sameAsApplyFixes=${actualText === expectedText}; bomKept=${expectedText.startsWith('\uFEFF')}; crlfKept=${expectedText.includes('\r\n')}; actualStart=${JSON.stringify(actualText.slice(0, 40))}; expectedStart=${JSON.stringify(expectedText.slice(0, 40))}`);
  }
}

function precommitWalk() {
  const root = path.join(tmp, 'precommit');
  const files = [];
  for (let index = 0; index < 150; index++) {
    const relative = `file ${index} ü.md`;
    write(path.join(root, relative), index % 3 === 0 ? '# Heading!\n' : '# Heading\n\ntext\n');
    files.push(relative);
  }

  const direct = canonicalDirectMap(directForFiles(root, files));
  const result = cli(['--json', ...files], {cwd: root});
  let problems = [];
  try {
    problems = compareMaps(direct, canonicalCliRows(parseCliJson(result)));
  } catch (error) {
    problems = [{kind: 'parse', message: error.message}];
  }

  check('pre-commit style run with 150 file names', result.code === 1 && problems.length === 0, 'markdownlint library with the same 150 files', `exit=${result.code}; mismatches=${problems.length}; first=${JSON.stringify(problems.slice(0, 1))}`);
}

function cli2SpotWalk() {
  const root = path.join(tmp, 'cli2spots');
  write(path.join(root, 'target.md'), '# Heading!\n');
  write(path.join(root, 'base.json'), '{"default":true,"MD026":false}\n');
  write(path.join(root, 'child.json'), '{"extends":"base.json"}\n');
  const ours = cli(['--config', 'child.json', 'target.md'], {cwd: root});
  const theirs = cli2(['--config', 'child.json', 'target.md'], {cwd: root});
  observe('markdownlint-cli2 spot comparison for --config with extends', 'markdownlint-cli2 same documented --config and extends behavior', `oursExit=${ours.code}; oursStderr=${ours.stderr}; cli2Exit=${theirs.code}; cli2Stdout=${theirs.stdout.slice(0, 500)}; cli2Stderr=${theirs.stderr}`);
}

function customRulesWalk() {
  const input = '# Input\n';
  const rulePath = path.join(repo, 'test', 'custom-rules', 'files', 'test-rule-1.cjs');
  const rule = require(rulePath);
  const direct = lint({
    markdownItFactory,
    config: {default: true},
    customRules: [rule],
    strings: {stdin: input},
  }).stdin;
  const result = cli(['--json', '--rules', 'test/custom-rules/files/test-rule-1.cjs', '--stdin'], {cwd: repo, input});
  let same = false;
  let why = '';
  try {
    same = JSON.stringify(canonicalErrors(direct)) === JSON.stringify(canonicalErrors(parseCliJson(result)));
  } catch (error) {
    why = error.message;
  }

  check('custom rule file matches markdownlint library', same && result.code === 1, 'markdownlint library with the same rule object', `exit=${result.code}; same=${same}; why=${why}; stderr=${result.stderr}`);
}

function basicWalk() {
  const version = cli(['--version']);
  check('--version matches package version', version.code === 0 && version.stdout.trim() === JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version, 'README usage', `exit=${version.code}; stdout=${version.stdout}; stderr=${version.stderr}`);
  const missing = cli(['no-such-file.md'], {cwd: tmp});
  observe('missing file exit status', 'README does not specify this border case; project test expects exit 0', `exit=${missing.code}; stderr=${missing.stderr}`);
  const stdinFix = cli(['--stdin', '--fix'], {cwd: tmp, input: '# Heading\n'});
  check('--fix with --stdin shows help as documented', stdinFix.code === 0 && stdinFix.stdout.includes('--help'), 'README option description and project test', `exit=${stdinFix.code}; stdoutStart=${stdinFix.stdout.slice(0, 100)}; stderr=${stdinFix.stderr}`);
}

try {
  basicWalk();
  customRulesWalk();
  configWalk();
  enableDisableWalk();
  ignoreWalk();
  outputWalk();
  duplicateWalk();
  symlinkWalk();
  fixWalk();
  precommitWalk();
  cli2SpotWalk();
  randomComparison(`${os.platform()}/${os.release()}`);
} catch (error) {
  details.push({fatal: error.stack});
}

const summary = {
  platform: os.platform(),
  release: os.release(),
  node: process.version,
  rows,
  details,
};
const outputFile = path.join(tmp, 'walk-results.json');
fs.writeFileSync(outputFile, JSON.stringify(summary, null, 2));
console.log('WALK RESULTS BEGIN');
for (const row of rows) {
  console.log(`${row.status}\t${row.name}\t${row.judge}\t${row.detail.replaceAll('\n', '\\n')}`);
}
if (details.length > 0) {
  console.log(`FATAL\t${JSON.stringify(details)}`);
}
console.log('WALK RESULTS END');
console.log(`WALK RESULT FILE ${outputFile}`);
