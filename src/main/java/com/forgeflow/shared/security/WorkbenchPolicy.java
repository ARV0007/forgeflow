package com.forgeflow.shared.security;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.Set;

/**
 * The Content-Security-Policy of the workbench page.
 *
 * The sign-in token lives in this page's localStorage, so any script that runs here can
 * take the account. app.js escapes what it shows; this is the second lock: the browser
 * runs /app.js and nothing else, wherever a stray tag might come from.
 *
 * Only the workbench. Previews and published sites carry their own sandbox policy, and
 * "Run with Node" has to load its runtime from StackBlitz.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 1)
public class WorkbenchPolicy extends OncePerRequestFilter {

    private static final Set<String> PATHS = Set.of("/", "/index.html");

    static final String POLICY = "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; "
            + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; "
            + "frame-src 'self' http: https:; frame-ancestors 'self'; form-action 'self'";

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        if (PATHS.contains(request.getRequestURI().substring(request.getContextPath().length()))) {
            response.setHeader("Content-Security-Policy", POLICY);
        }
        chain.doFilter(request, response);
    }
}
