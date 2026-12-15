// Each fixture must build directly from source, with no Dockerfile or build overrides.
function automatic(autoStack, language, files, test) {
  return { autoStack, language, files, answer: '42', port: 8181, health: '/health',
    args: ['--port', '8181', ...(test ? ['--test', test] : [])] };
}

const javaSource = `import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
public class Main {
  static int answer() { return 6*7; }
  public static void main(String[] args) throws Exception {
    if (args.length > 0) {
      if (answer() != 42) throw new AssertionError();
      System.out.println("Java check passed");
      return;
    }
    var server = HttpServer.create(new InetSocketAddress(Integer.parseInt(System.getenv("PORT"))), 0);
    server.createContext("/", req -> {
      String path = req.getRequestURI().getPath();
      var response = (path.equals("/answer") ? String.valueOf(answer()) : path.equals("/health") ? "ok" : "").getBytes();
      req.sendResponseHeaders(200, response.length);
      try (var os = req.getResponseBody()) { os.write(response); }
    });
    server.start();
  }
}
`;

export const extended = {
  ruby: automatic('ruby', 'Ruby', {
    Gemfile: `source 'https://rubygems.org'
gem 'math_demo', path: './math_demo'
`,
    'math_demo/math_demo.gemspec': `Gem::Specification.new do |s|
  s.name = 'math_demo'
  s.version = '1.0.0'
  s.authors = ['Demo']
  s.summary = 'Local fixture'
  s.files = ['lib/math_demo.rb']
end
`,
    'math_demo/lib/math_demo.rb': 'def answer; 6 * 7; end\n',
    'server.rb': String.raw`require 'socket'
require 'math_demo'
if ARGV.first == 'test'
  abort('mismatch') unless answer == 42
  puts 'Ruby check passed'
  exit
end
server = TCPServer.new('0.0.0.0', ENV.fetch('PORT').to_i)
loop do
  client = server.accept
  path = client.gets.to_s.split[1]
  while (line = client.gets) && !line.strip.empty?
  end
  body = path == '/answer' ? answer.to_s : (path == '/health' ? 'ok' : '')
  client.write "HTTP/1.1 200 OK\r\nContent-Length: #{body.bytesize}\r\nConnection: close\r\n\r\n#{body}"
  client.close
end
`,
  }, 'bundle exec ruby server.rb test'),
  php: automatic('php', 'PHP', {
    'composer.json': { name: 'demo/acceptance', autoload: { 'psr-4': { 'Demo\\': 'src/' } },
      scripts: { test: 'php router.php test' } },
    'src/Answer.php': String.raw`<?php
namespace Demo;
class Answer { public static function value() { return 6 * 7; } }
`,
    'router.php': String.raw`<?php
require __DIR__.'/vendor/autoload.php';
if (PHP_SAPI === 'cli') {
    if (Demo\Answer::value() !== 42) exit(1);
    exit("PHP check passed");
}
echo match ($_SERVER['REQUEST_URI']) {
    '/answer' => Demo\Answer::value(),
    '/health' => 'ok',
    default => '',
};
`,
  }),
  dotnet: automatic('dotnet', '.NET', {
    'Demo.csproj': `<Project Sdk="Microsoft.NET.Sdk.Web">
  <PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <NuGetAudit>false</NuGetAudit>
  </PropertyGroup>
</Project>`,
    'Program.cs': `int Answer() => 6 * 7;
if (args.Contains("test")) {
    if (Answer() != 42) throw new Exception("mismatch");
    Console.WriteLine(".NET check passed");
    return;
}
var app = WebApplication.CreateBuilder(args).Build();
app.MapGet("/health", () => "ok");
app.MapGet("/answer", () => Answer().ToString());
app.Run();
`,
  }, 'dotnet /out/Demo.dll test'),
  java: automatic('java', 'Java', { 'Main.java': javaSource }, 'java -cp classes Main test'),
  maven: automatic('java', 'Java', {
    'pom.xml': `<project><modelVersion>4.0.0</modelVersion><groupId>org.example</groupId>
<artifactId>demo</artifactId><version>1</version>
<properties><maven.compiler.release>21</maven.compiler.release></properties></project>`,
    'src/main/java/demo/Main.java': 'package demo;\n' + javaSource,
  }, 'java -cp target/classes demo.Main test'),
  rust: automatic('rust', 'Rust', {
    'Cargo.lock': 'version = 3\n[[package]]\nname = "acceptance"\nversion = "1.0.0"\n',
    'Cargo.toml': '[package]\nname = "acceptance"\nversion = "1.0.0"\nedition = "2021"\n',
    'src/main.rs': String.raw`use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
fn answer() -> u32 { 6 * 7 }
#[test]
fn test_answer() { assert_eq!(answer(),42); }
fn main() -> std::io::Result<()> {
    let port: u16 = std::env::var("PORT").unwrap().parse().unwrap();
    for conn in TcpListener::bind(("0.0.0.0", port))?.incoming() {
        let mut conn = conn?;
        let mut headers = BufReader::new(&conn).lines();
        let path = headers.next().transpose()?.unwrap_or_default();
        for line in headers { if line?.is_empty() { break; } }
        let body = match path.split_whitespace().nth(1) { Some("/answer") => answer().to_string(), Some("/health") => "ok".into(), _ => String::new() };
        write!(conn, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body)?;
    }
    Ok(())
}
`,
  }),
};
