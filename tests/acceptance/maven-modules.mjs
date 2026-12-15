// A nested Spring service consumes an upstream library. The other executable
// makes guessing a default unsafe, and must not participate in the selected build.
const parent = (artifact, relative = '../pom.xml') => `
  <parent><groupId>demo</groupId><artifactId>${artifact}</artifactId><version>1.0.0</version>
    <relativePath>${relative}</relativePath></parent>`;
const project = (body) => `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  ${body}
</project>
`;
const junit = `<dependency><groupId>junit</groupId><artifactId>junit</artifactId>
      <version>4.13.2</version><scope>test</scope></dependency>`;

export const mavenModules = {
  'maven-modules': {
    autoStack: 'java', language: 'Java', port: 8181, health: '/health', answer: '42',
    args: ['--module', 'services/orders', '--port', '8181'],
    proof: /OrdersApiTest verified shared Pricing total 42/,
    files: {
      'pom.xml': project(`<parent>
    <groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId>
    <version>3.4.5</version><relativePath/>
  </parent>
  <groupId>demo</groupId><artifactId>shop</artifactId><version>1.0.0</version>
  <packaging>pom</packaging>
  <properties><java.version>21</java.version></properties>
  <modules><module>shared</module><module>services</module></modules>`),
      'shared/pom.xml': project(`${parent('shop')}
  <artifactId>pricing</artifactId>
  <dependencies>${junit}</dependencies>`),
      'shared/src/main/java/demo/Pricing.java': `package demo;
public final class Pricing {
    public static int total(int units, int price) {
        return Math.multiplyExact(units, price);
    }
}
`,
      'shared/src/test/java/demo/PricingTest.java': `package demo;
import org.junit.Test;
import static org.junit.Assert.assertEquals;
public class PricingTest {
    @Test public void zeroUnitsIsFree() { assertEquals(0, Pricing.total(0, 9)); }
}
`,
      'services/pom.xml': project(`${parent('shop')}
  <artifactId>services</artifactId><packaging>pom</packaging>
  <modules><module>orders</module><module>worker</module></modules>`),
      'services/worker/pom.xml': project(`${parent('services')}
  <artifactId>worker</artifactId>`),
      'services/worker/src/main/java/demo/Worker.java': `package demo;
public class Worker {
    public static void main(String[] args) { System.out.println("worker"); }
}
`,
      'services/orders/pom.xml': project(`${parent('services')}
  <artifactId>orders</artifactId>
  <dependencies>
    <dependency><groupId>demo</groupId><artifactId>pricing</artifactId><version>1.0.0</version></dependency>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
    ${junit}
  </dependencies>
  <build><plugins><plugin>
    <groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId>
  </plugin></plugins></build>`),
      'services/orders/src/main/resources/application.properties': 'server.port=8080\n',
      'services/orders/src/main/java/demo/OrdersApi.java': `package demo;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class OrdersApi {
    public static void main(String[] args) { SpringApplication.run(OrdersApi.class, args); }
    @GetMapping("/health")
    public String health() { return "ok"; }
    @GetMapping("/answer")
    public String answer() { return Integer.toString(Pricing.total(6, 7)); }
}
`,
      'services/orders/src/test/java/demo/OrdersApiTest.java': `package demo;
import org.junit.Test;
import static org.junit.Assert.assertEquals;
public class OrdersApiTest {
    @Test public void usesSharedPrice() {
        assertEquals(12, Pricing.total(3, 4));
        String result = new OrdersApi().answer();
        assertEquals("42", result);
        System.out.println("OrdersApiTest verified shared Pricing total " + result);
    }
}
`,
    },
  },
};
