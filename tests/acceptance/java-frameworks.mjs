// Both builds use the same production code and JUnit assertions. The generated
// Dockerfile must infer the build tool, test command, entry point and classpath.
const common = {
  autoStack: 'java', language: 'Java', port: 8181, health: '/health', answer: '42',
  args: ['--port', '8181'],
};
const business = {
  'src/main/java/demo/Order.java': `package demo;

final class Order {
    static int total(int units, int price) {
        return Math.multiplyExact(units, price);
    }
}
`,
  'src/test/java/demo/OrderTest.java': `package demo;

import org.junit.Test;
import static org.junit.Assert.assertEquals;

public class OrderTest {
    @Test public void computesOrderTotal() {
        assertEquals(42, Order.total(6, 7));
        assertEquals(12, Order.total(3, 4));
        assertEquals(0, Order.total(0, 7));
    }
}
`,
};

export const javaFrameworks = {
  gradle: {
    ...common,
    files: {
      ...business,
      'settings.gradle': "rootProject.name = 'order-demo'\n",
      'build.gradle': `plugins { id 'java' }
java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }
repositories { mavenCentral() }
dependencies { testImplementation 'junit:junit:4.13.2' }
test { testLogging { events 'passed', 'failed' } }
`,
      'src/main/java/demo/OrderServer.java': `package demo;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public class OrderServer {
    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(System.getenv("PORT"));
        var server = HttpServer.create(new InetSocketAddress(port), 0);
        server.createContext("/", request -> {
            String body = switch (request.getRequestURI().getPath()) {
                case "/health" -> "ok";
                case "/answer" -> Integer.toString(Order.total(6, 7));
                default -> "";
            };
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            request.sendResponseHeaders(body.isEmpty() ? 404 : 200, bytes.length);
            try (var response = request.getResponseBody()) { response.write(bytes); }
        });
        server.start();
    }
}
`,
    },
  },
  'spring-boot': {
    ...common,
    files: {
      ...business,
      'pom.xml': `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.4.5</version>
    <relativePath/>
  </parent>
  <groupId>demo</groupId><artifactId>orders</artifactId><version>1.0.0</version>
  <properties><java.version>21</java.version></properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId>
    </dependency>
    <dependency>
      <groupId>junit</groupId><artifactId>junit</artifactId><version>4.13.2</version><scope>test</scope>
    </dependency>
  </dependencies>
  <build><plugins><plugin>
    <groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId>
  </plugin></plugins></build>
</project>
`,
      'src/main/resources/application.properties': 'server.port=8080\n',
      'src/main/java/demo/OrderApi.java': `package demo;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class OrderApi {
    public static void main(String[] args) { SpringApplication.run(OrderApi.class, args); }

    @GetMapping("/health")
    public String health() { return "ok"; }

    @GetMapping("/answer")
    public String answer() { return Integer.toString(Order.total(6, 7)); }
}
`,
    },
  },
};
