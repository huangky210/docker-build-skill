// Keep the detector, renderer and container test target in one registry.
import { inspectJava, renderJava } from './java.mjs';
import { inspectRuby, inspectPhp, renderRuby, renderPhp } from './interpreted.mjs';
import { inspectRust, inspectDotnet, renderRust, renderDotnet } from './compiled.mjs';

export const templates = {
  java: { label: 'Java', markers: ['pom.xml', 'build.gradle', 'build.gradle.kts'], inspect: inspectJava, render: renderJava, testStage: 'build' },
  ruby: { label: 'Ruby', markers: ['Gemfile', 'config.ru', 'bin/rails', 'server.rb', 'app.rb', 'main.rb'], inspect: inspectRuby, render: renderRuby },
  php: { label: 'PHP', markers: ['composer.json', 'public/index.php', 'index.php', 'public/router.php', 'router.php'], inspect: inspectPhp, render: renderPhp },
  rust: { label: 'Rust', markers: ['Cargo.toml'], inspect: inspectRust, render: renderRust, testStage: 'build' },
  dotnet: { label: '.NET', markers: [], inspect: inspectDotnet, render: renderDotnet, testStage: 'build' },
};
