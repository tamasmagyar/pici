import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createNpmConfig, renderUserConfig, userConfigPath } from './npm-config';
import { useProject } from '../test/helpers/in-process';

const context = useProject();
const REGISTRY = {
  sources: ['/app/.yarnrc.yml'],
  settings: [
    ['registry', 'https://npm.example.com/'],
    ['//npm.example.com/:_authToken', 'a#b;c"d'],
  ] as Array<[string, string]>,
};
const BLOCK =
  '; Added by pici from /app/.yarnrc.yml\n' +
  '"registry"="https://npm.example.com/"\n' +
  '"//npm.example.com/:_authToken"="a#b;c\\"d"\n';

describe('userConfigPath', () => {
  it('is ~/.npmrc by default', () => {
    expect(userConfigPath({})).toBe(path.join(os.homedir(), '.npmrc'));
    expect(userConfigPath({ npm_config_userconfig: '' })).toBe(path.join(os.homedir(), '.npmrc'));
  });

  it.each([
    ['NPM_CONFIG_USERCONFIG', 'custom/npmrc', () => path.resolve('custom/npmrc')],
    ['npm_config_userconfig', '~/custom', () => path.join(os.homedir(), 'custom')],
  ])('follows %s', (name, value, expected) => {
    expect(userConfigPath({ [name]: value })).toBe(expected());
  });
});

describe('renderUserConfig', () => {
  it.each([
    ['', BLOCK],
    ['color=false', `color=false\n${BLOCK}`],
    ['color=false\n', `color=false\n${BLOCK}`],
    ['a=1\n[section]\nb=2\n', `a=1\n${BLOCK}[section]\nb=2\n`],
  ])('adds the settings after the top-level ones of %j', (existing, expected) => {
    expect(renderUserConfig(existing, REGISTRY)).toBe(expected);
  });
});

describe('createNpmConfig', () => {
  it('writes a private file outside the project, merged with the user config', () => {
    fs.writeFileSync(path.join(context.project.home, '.npmrc'), 'fund=false');
    process.env.NPM_CONFIG_USERCONFIG = '';
    process.env.Npm_Config_UserConfig = '';

    const config = createNpmConfig(REGISTRY);

    expect(fs.readFileSync(config.file, 'utf-8')).toBe(`fund=false\n${BLOCK}`);
    expect(path.dirname(path.dirname(config.file))).toBe(path.resolve(os.tmpdir()));
    if (process.platform !== 'win32') {
      expect(fs.statSync(config.file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(config.file)).mode & 0o777).toBe(0o700);
    }
    const names = Object.keys(config.env).filter(name => /^npm_config_userconfig$/i.test(name));
    expect(names).toEqual(['npm_config_userconfig']);
    expect(config.env.npm_config_userconfig).toBe(config.file);
    expect(config.env.PATH).toBe(process.env.PATH);

    config.dispose();
    expect(fs.existsSync(path.dirname(config.file))).toBe(false);
  });

  it('works without a user config', () => {
    const config = createNpmConfig(REGISTRY);
    expect(fs.readFileSync(config.file, 'utf-8')).toBe(BLOCK);
    config.dispose();
  });

  it('fails, leaving nothing behind, if the user config cannot be read', () => {
    fs.mkdirSync(path.join(context.project.home, '.npmrc'));
    const before = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('pici-npmrc-'));
    expect(() => createNpmConfig(REGISTRY)).toThrow();
    const after = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('pici-npmrc-'));
    expect(after).toEqual(before);
  });
});
