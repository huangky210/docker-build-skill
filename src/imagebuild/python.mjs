// 安装命令与扫描共用同一优先级。原始清单保留版本、extras、环境标记和相对引用。
// 这里只选择当前目录的安装方式，兄弟服务由扫描阶段独立选择。
export function pythonInstallCommand(manifests) {
  const files = new Set(manifests);
  const pip = 'pip install --no-cache-dir';
  if (files.has('requirements.txt')) return pip + ' -r requirements.txt';
  if (files.has('pyproject.toml') || files.has('setup.py')) return pip + ' .';
  if (files.has('Pipfile')) {
    const action = files.has('Pipfile.lock') ? 'sync' : 'install';
    return pip + ' pipenv && python3 -m pipenv ' + action + ' --system';
  }
  const alternatives = [...files].filter((file) => /^requirements[\w.-]*\.txt$/i.test(file));
  if (alternatives.length === 1) return pip + ' -r ' + alternatives[0];
  // 无主清单且存在多个环境，不能擅自拼接所有开发、生产和测试配置。
  return null;
}
