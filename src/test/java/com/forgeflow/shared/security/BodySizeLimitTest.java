package com.forgeflow.shared.security;

import org.junit.jupiter.api.Test;
import org.springframework.mock.web.DelegatingServletInputStream;

import java.io.ByteArrayInputStream;
import java.io.IOException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class BodySizeLimitTest {

    @Test
    void picturesAndZipsGetMoreRoomThanEverythingElse() {
        assertThat(BodySizeLimit.limitFor("/api/v1/auth/login")).isEqualTo(BodySizeLimit.MB);
        assertThat(BodySizeLimit.limitFor("/api/v1/projects/4/chat/sessions/2/messages/stream")).isEqualTo(BodySizeLimit.WITH_IMAGES);
        assertThat(BodySizeLimit.limitFor("/api/v1/projects/4/import/zip")).isEqualTo(BodySizeLimit.ZIP);
    }

    /** A chunked body declares no length, so it is cut off where the limit falls. */
    @Test
    void aBodyWithNoDeclaredLengthIsCountedAsItIsRead() throws IOException {
        byte[] body = new byte[100];
        assertThat(new BodySizeLimit.CountedStream(new DelegatingServletInputStream(new ByteArrayInputStream(body)), 100)
                .readAllBytes()).hasSize(100);
        assertThatThrownBy(() -> new BodySizeLimit.CountedStream(
                new DelegatingServletInputStream(new ByteArrayInputStream(body)), 99).readAllBytes())
                .isInstanceOf(IOException.class);
    }
}
