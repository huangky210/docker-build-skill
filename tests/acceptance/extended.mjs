// Detected languages without a built-in template. The project's own Dockerfile
// must compile/serve real code. Every command checks the same function used by HTTP.
const library = 'public.ecr.aws/docker/library/';
function custom(language, from, files, build, command, test) {
  const Dockerfile = ['FROM ' + from, 'WORKDIR /app', 'COPY . .', build, 'EXPOSE 8181',
    'CMD ' + JSON.stringify(command), ''].join('\n');
  return { language, files: { ...files, Dockerfile }, answer: '42', port: 8181, health: '/health',
    args: ['--health','/health','--test',test] };
}
export const extended = {
  ruby: custom('Ruby', library+'ruby:3.3-alpine', {
    Gemfile: '# No external dependencies\n',
    'server.rb': String.raw`require 'socket'
def answer
  6 * 7
end
if ARGV.first == 'test'
  abort('mismatch') unless answer == 42
  puts 'Ruby check passed'
  exit
end
server = TCPServer.new('0.0.0.0', 8181)
loop do
  client = server.accept
  path = client.gets.to_s.split[1]
  while (line = client.gets) && !line.strip.empty?
  end
  body = path == '/answer' ? answer.to_s : 'ok'
  client.write "HTTP/1.1 200 OK\r\nContent-Length: #{body.bytesize}\r\nConnection: close\r\n\r\n#{body}"
  client.close
end
`,
  }, 'RUN ruby -c server.rb', ['ruby','server.rb'], 'ruby server.rb test'),
  php: custom('PHP', library+'php:8.3-cli-alpine', {
    'composer.json': { name: 'demo/acceptance', require: {} },
    'router.php': `<?php
function answer() { return 6 * 7; }
if (PHP_SAPI === 'cli') {
    if (answer() !== 42) exit(1);
    exit("PHP check passed");
}
echo $_SERVER['REQUEST_URI'] === '/answer' ? answer() : 'ok';
`,
  }, 'RUN php -l router.php', ['php','-S','0.0.0.0:8181','router.php'], 'php router.php test'),
  dotnet: custom('.NET', 'mcr.microsoft.com/dotnet/sdk:8.0-alpine', {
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
app.Run("http://0.0.0.0:8181");
`,
  }, 'ENV DOTNET_CLI_TELEMETRY_OPTOUT=1\nRUN dotnet build -c Release --ignore-failed-sources',
  ['dotnet','bin/Release/net8.0/Demo.dll'], 'dotnet bin/Release/net8.0/Demo.dll test'),
  java: custom('Java', library+'eclipse-temurin:21-jdk', {
    'pom.xml': '<project><modelVersion>4.0.0</modelVersion><groupId>org.example</groupId><artifactId>demo</artifactId><version>1</version></project>',
    'Main.java': `import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
public class Main {
  static int answer() { return 6*7; }
  public static void main(String[] args) throws Exception {
    if (args.length > 0) {
      if (answer() != 42) throw new AssertionError();
      System.out.println("Java check passed");
      return;
    }
    var server = HttpServer.create(new InetSocketAddress(8181), 0);
    server.createContext("/", req -> {
      var response = (req.getRequestURI().getPath().equals("/answer") ? String.valueOf(answer()) : "ok").getBytes();
      req.sendResponseHeaders(200, response.length);
      try (var os = req.getResponseBody()) { os.write(response); }
    });
    server.start();
  }
}
`,
  }, 'RUN javac Main.java', ['java','Main'], 'java Main test'),
  rust: custom('Rust', library+'rust:1.85-slim', {
    'Cargo.toml': '[package]\nname = "acceptance"\nversion = "1.0.0"\nedition = "2021"\n',
    'src/main.rs': String.raw`use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
fn answer() -> u32 { 6 * 7 }
#[test]
fn test_answer() { assert_eq!(answer(),42); }
fn main() -> std::io::Result<()> {
    for conn in TcpListener::bind("0.0.0.0:8181")?.incoming() {
        let mut conn = conn?;
        let mut headers = BufReader::new(&conn).lines();
        let path = headers.next().transpose()?.unwrap_or_default();
        for line in headers { if line?.is_empty() { break; } }
        let body = if path.starts_with("GET /answer ") { answer().to_string() } else { "ok".into() };
        write!(conn, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body)?;
    }
    Ok(())
}
`,
  }, 'RUN cargo build --offline', ['./target/debug/acceptance'], 'cargo test --offline'),
};
