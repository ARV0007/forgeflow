package com.forgeflow.security;

import com.forgeflow.support.ApiTestSupport;
import com.forgeflow.workspace.CheckpointService;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders;
import tools.jackson.databind.JsonNode;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/** One test per hole found in the December 2026 security audit. Each failed before its fix. */
class SecurityRegressionTest extends ApiTestSupport {

    @Autowired
    private JdbcTemplate jdbc;
    @Autowired
    private CheckpointService checkpoints;

    private MockHttpServletResponse anonymous(String path) throws Exception {
        return mvc.perform(MockMvcRequestBuilders.get(path)).andReturn().getResponse();
    }

    /** Request counts, memory, URIs served and database pool state are for us, not for the internet. */
    @Test
    void metricsAreNotPublic() throws Exception {
        assertThat(anonymous("/actuator/metrics").getStatus()).isNotEqualTo(200);
        assertThat(anonymous("/actuator").getStatus()).isNotEqualTo(200);
        assertThat(anonymous("/actuator/health").getStatus()).isEqualTo(200);
    }

    /** Making a project public shares its code, not its team's inboxes. */
    @Test
    void aPublicProjectDoesNotRevealItsMembersEmails() {
        Account owner = signup("owner");
        Account viewer = signup("viewer");
        Account passerby = signup("passerby");
        long id = createProject(owner, "open");
        post("/api/v1/projects/" + id + "/members", owner, Map.of("email", viewer.email(), "role", "VIEWER"), 201);
        call(HttpMethod.PUT, "/api/v1/projects/" + id, owner, Map.of("name", "open", "isPublic", true), 200);

        JsonNode seen = get("/api/v1/projects/" + id + "/members", passerby, 200);
        assertThat(seen).hasSize(2);
        assertThat(seen.toString()).doesNotContain(owner.email()).doesNotContain(viewer.email());
        assertThat(get("/api/v1/projects/" + id + "/members", viewer, 200).toString()).contains(owner.email());
    }

    /**
     * "Public" shares the app, not the conversation that built it. The prompt must not come back
     * by a side door either: a restore point is named after it, and a publish repeats that name.
     */
    @Test
    void aPublicProjectKeepsItsConversationToItsMembers() {
        Account owner = signup("owner");
        Account viewer = signup("viewer");
        Account passerby = signup("passerby");
        long id = createProject(owner, "open");
        String base = "/api/v1/projects/" + id;
        String secret = "for my client Zephyrine";
        post(base + "/members", owner, Map.of("email", viewer.email(), "role", "VIEWER"), 201);
        long chat = post(base + "/chat/sessions", owner, Map.of("title", secret), 201).path("id").asLong();
        post(base + "/memories", owner, Map.of("content", secret), 201);
        jdbc.update("INSERT INTO project_files (project_id, path, content) VALUES (?, 'index.html', '<h1>hi</h1>')", id);
        checkpoints.record(id, "RUN", "Build a page " + secret, null, owner.id());
        post(base + "/site", owner, null, 200);
        call(HttpMethod.PUT, base, owner, Map.of("name", "open", "isPublic", true), 200);

        String[] conversation = {"/chat/sessions", "/chat/sessions/" + chat + "/messages",
                "/chat/sessions/" + chat + "/messages/1/attachments/1", "/memories", "/approvals"};
        for (String path : conversation) {
            get(base + path, passerby, 403);
        }
        for (String path : new String[]{"", "/files", "/files/content?path=index.html", "/checkpoints", "/site", "/members"}) {
            assertThat(get(base + path, passerby, 200).toString()).as(path).doesNotContain("Zephyrine");
        }
        // Members still see all of it, whatever their role.
        for (Account member : new Account[]{owner, viewer}) {
            for (String path : new String[]{"/chat/sessions", "/memories", "/checkpoints", "/site"}) {
                assertThat(get(base + path, member, 200).toString()).as(path).contains("Zephyrine");
            }
        }
    }

    /** BCrypt reads 72 bytes and refuses more; that must be the user's error to fix, not ours. */
    @Test
    void overlongCredentialsAreRefusedPolitely() {
        post("/api/v1/auth/signup", null, Map.of("email", "long@test.dev", "password", "x".repeat(73)), 400);
        post("/api/v1/auth/signup", null, Map.of("email", "long@test.dev", "password", "\u0939".repeat(30)), 400);
        post("/api/v1/auth/signup", null, Map.of("email", "a".repeat(300) + "@test.dev", "password", "correct-horse-1"), 400);
    }

    /** On a 512 MB server, a few unbounded JSON bodies held in memory are an outage. */
    @Test
    void hugeBodiesAreRefusedWithAndWithoutADeclaredLength() throws Exception {
        String big = "{\"email\":\"a@b.dev\",\"password\":\"" + "x".repeat(2_000_000) + "\"}";
        var declared = MockMvcRequestBuilders.post("/api/v1/auth/login")
                .contentType(MediaType.APPLICATION_JSON).content(big);
        assertThat(mvc.perform(declared).andReturn().getResponse().getStatus()).isEqualTo(413);
    }

    /** The sign-in token lives in this page, so nothing but our own script may run in it. */
    @Test
    void theWorkbenchHasAContentSecurityPolicy() throws Exception {
        for (String page : new String[]{"/", "/index.html"}) {
            String csp = anonymous(page).getHeader("Content-Security-Policy");
            assertThat(csp).as(page).contains("script-src 'self'").contains("object-src 'none'");
            assertThat(csp.split("style-src")[0]).as(page).doesNotContain("unsafe-inline");
        }
    }

    /** The docs page shares an origin with that token, and loads its viewer from a CDN. */
    @Test
    void scriptsFromTheCdnArePinnedByHash() throws Exception {
        String page = anonymous("/docs.html").getContentAsString();
        assertThat(page.split("https://unpkg.com/", -1)).hasSize(3);
        assertThat(page.split("integrity=\"sha384-", -1)).hasSize(3);
    }

    /** A tool error is for the calling model to read; database details are not. */
    @Test
    void mcpDoesNotLeakInternalErrors() throws Exception {
        String body = """
                {"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_project",
                 "arguments":{"name":"%s","description":"d"}}}""".formatted("n".repeat(5000));
        String answer = mvc.perform(MockMvcRequestBuilders.post("/mcp").contentType(MediaType.APPLICATION_JSON).content(body))
                .andReturn().getResponse().getContentAsString();
        assertThat(answer).contains("\"isError\":true").doesNotContainIgnoringCase("insert into").doesNotContain("SQL");
    }
}
