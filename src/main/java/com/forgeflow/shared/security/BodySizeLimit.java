package com.forgeflow.shared.security;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletInputStream;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

/**
 * A ceiling on request bodies, before anything reads them.
 *
 * Tomcat limits form posts, not JSON: a body is read into memory whole, for as long as
 * the client keeps sending. On a 512 MB instance a handful of those is an outage, and
 * the sign-in endpoints accept them from anybody.
 *
 * A declared length over the limit is a 413 at once. A body with no declared length is
 * counted as it is read, and cut off.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 2)
public class BodySizeLimit extends OncePerRequestFilter {

    static final long MB = 1024 * 1024;
    /** Three 4 MB pictures in base64, plus the message. */
    static final long WITH_IMAGES = 18 * MB;
    /** Above the importer's own 20 MB, so its friendlier message wins. */
    static final long ZIP = 25 * MB;

    private static final Pattern IMAGES =
            Pattern.compile("^/api/v1/projects/\\d+/chat/sessions/\\d+/messages(/stream|/\\d+/visual-review)?$");
    private static final Pattern IMPORT = Pattern.compile("^/api/v1/projects/\\d+/import/zip$");

    static long limitFor(String path) {
        return IMPORT.matcher(path).matches() ? ZIP : IMAGES.matcher(path).matches() ? WITH_IMAGES : MB;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        long limit = limitFor(request.getRequestURI().substring(request.getContextPath().length()));
        if (request.getContentLengthLong() > limit) {
            response.setStatus(HttpServletResponse.SC_REQUEST_ENTITY_TOO_LARGE);
            response.setContentType("application/problem+json");
            response.getWriter().write("""
                    {"type":"about:blank","title":"Payload Too Large","status":413,"detail":"The request is over %d MB"}"""
                    .formatted(limit / MB));
            return;
        }
        chain.doFilter(request.getContentLengthLong() >= 0 ? request : new Counted(request, limit), response);
    }

    private static final class Counted extends HttpServletRequestWrapper {

        private final long limit;
        private ServletInputStream stream;

        Counted(HttpServletRequest request, long limit) {
            super(request);
            this.limit = limit;
        }

        @Override
        public ServletInputStream getInputStream() throws IOException {
            if (stream == null) {
                stream = new CountedStream(super.getInputStream(), limit);
            }
            return stream;
        }

        @Override
        public BufferedReader getReader() throws IOException {
            String enc = getCharacterEncoding();
            return new BufferedReader(new InputStreamReader(getInputStream(),
                    enc == null ? StandardCharsets.UTF_8 : Charset.forName(enc)));
        }
    }

    static final class CountedStream extends ServletInputStream {

        private final ServletInputStream in;
        private final long limit;
        private long seen;

        CountedStream(ServletInputStream in, long limit) {
            this.in = in;
            this.limit = limit;
        }

        private int count(int n) throws IOException {
            seen += Math.max(n, 0);
            if (seen > limit) {
                throw new IOException("request body is over " + limit + " bytes");
            }
            return n;
        }

        @Override
        public int read() throws IOException {
            int b = in.read();
            count(b < 0 ? 0 : 1);
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            return count(in.read(b, off, len));
        }

        @Override
        public boolean isFinished() {
            return in.isFinished();
        }

        @Override
        public boolean isReady() {
            return in.isReady();
        }

        @Override
        public void setReadListener(ReadListener listener) {
            in.setReadListener(listener);
        }
    }
}
