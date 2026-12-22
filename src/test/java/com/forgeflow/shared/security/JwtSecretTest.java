package com.forgeflow.shared.security;

import io.jsonwebtoken.JwtException;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.security.Keys;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Date;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** Whoever knows the signing key can be anybody, so a key from the repository is no key. */
class JwtSecretTest {

    @Test
    void refusesEverySecretThisRepositoryHasPublished() {
        for (String s : JwtService.PUBLISHED_SECRETS) {
            assertThatThrownBy(() -> new JwtService(s, 60, 30)).isInstanceOf(IllegalStateException.class);
        }
    }

    @Test
    void withNoSecretEveryRunGetsItsOwnKey() {
        JwtService mine = new JwtService("", 60, 30);
        String token = mine.generateToken(7L, "a@test.dev");
        assertThat(mine.extractUserId(token)).isEqualTo(7L);
        assertThatThrownBy(() -> new JwtService("", 60, 30).extractUserId(token)).isInstanceOf(JwtException.class);
    }

    @Test
    void refusesATokenSignedForSomethingElse() {
        String secret = "a-private-secret-of-at-least-32-characters";
        String foreign = Jwts.builder().subject("1").expiration(new Date(System.currentTimeMillis() + 60_000))
                .signWith(Keys.hmacShaKeyFor(secret.getBytes(StandardCharsets.UTF_8))).compact();
        assertThatThrownBy(() -> new JwtService(secret, 60, 30).extractUserId(foreign)).isInstanceOf(JwtException.class);
    }
}
