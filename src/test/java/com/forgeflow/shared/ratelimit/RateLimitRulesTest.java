package com.forgeflow.shared.ratelimit;

import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;

import static org.assertj.core.api.Assertions.assertThat;

class RateLimitRulesTest {

    private final RateLimitRules rules = new RateLimitRules(10, 6, 30, 20, 300);

    private String bucket(String method, String path, Long user) {
        MockHttpServletRequest r = new MockHttpServletRequest(method, path);
        r.setRemoteAddr("203.0.113.7");
        RateLimitRules.Match m = rules.match(r, user);
        return m == null ? null : m.limit().name() + " " + m.key();
    }

    @Test
    void eachRequestLandsInExactlyTheRightBucket() {
        assertThat(bucket("POST", "/api/v1/auth/login", null)).isEqualTo("auth ip:203.0.113.7");
        assertThat(bucket("POST", "/api/v1/auth/signup", null)).isEqualTo("auth ip:203.0.113.7");
        assertThat(bucket("POST", "/mcp", null)).isEqualTo("mcp ip:203.0.113.7");

        assertThat(bucket("POST", "/api/v1/projects/4/generate", 9L)).isEqualTo("ai user:9");
        assertThat(bucket("POST", "/api/v1/projects/4/generate/stream", 9L)).isEqualTo("ai user:9");
        assertThat(bucket("POST", "/api/v1/projects/4/chat/sessions/2/messages", 9L)).isEqualTo("ai user:9");
        assertThat(bucket("POST", "/api/v1/projects/4/chat/sessions/2/messages/stream", 9L)).isEqualTo("ai user:9");
        assertThat(bucket("POST", "/api/v1/projects/4/chat/sessions/2/retry/stream", 9L)).isEqualTo("ai user:9");
        assertThat(bucket("POST", "/api/v1/projects/4/members", 9L)).isEqualTo("invites user:9");

        // Reading chat history is not a model call.
        assertThat(bucket("GET", "/api/v1/projects/4/chat/sessions/2/messages", 9L)).isEqualTo("api user:9");
        assertThat(bucket("POST", "/api/v1/projects", 9L)).isEqualTo("api user:9");

        // Not limited: anonymous non-auth calls (they 401 anyway) and preview content.
        assertThat(bucket("GET", "/api/v1/projects", null)).isNull();
        assertThat(bucket("GET", "/p/abc/index.html", null)).isNull();
    }

    /** Spring MVC decodes %6F and serves the login, so the limiter has to read the path the same way. */
    @Test
    void percentEncodingDoesNotChangeTheBucket() {
        assertThat(bucket("POST", "/api/v1/auth/l%6Fgin", null)).isEqualTo("auth ip:203.0.113.7");
        assertThat(bucket("POST", "/api/v1/projects/4/%61sk", 9L)).isEqualTo("ai user:9");
    }

    /** Everything that spends model tokens belongs in the AI bucket, whatever its method or path. */
    @Test
    void everyModelCallIsAnAiCall() {
        assertThat(bucket("POST", "/api/v1/projects/4/chat/sessions/2/messages/7/visual-review", 9L)).isEqualTo("ai user:9");
        assertThat(search("mode", "agentic")).isEqualTo("ai user:9");
        assertThat(search("rerank", "true")).isEqualTo("ai user:9");
        assertThat(search("mode", "hybrid")).isEqualTo("api user:9");
    }

    private String search(String name, String value) {
        MockHttpServletRequest r = new MockHttpServletRequest("GET", "/api/v1/projects/4/search");
        r.setParameter(name, value);
        return rules.match(r, 9L).limit().name() + " " + rules.match(r, 9L).key();
    }
}
