package com.forgeflow.account;

import com.forgeflow.shared.BadRequestException;
import java.nio.charset.StandardCharsets;
import com.forgeflow.account.dto.AuthResponse;
import com.forgeflow.account.dto.LoginRequest;
import com.forgeflow.account.dto.SignupRequest;
import com.forgeflow.shared.security.JwtService;
import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.Locale;

@Service
public class AuthService {

    private final UserRepository users;
    private final PasswordEncoder encoder;
    private final JwtService jwt;
    private final String decoyHash;

    public AuthService(UserRepository users, PasswordEncoder encoder, JwtService jwt) {
        this.users = users;
        this.encoder = encoder;
        this.jwt = jwt;
        this.decoyHash = encoder.encode("no account has this password");
    }

    @Transactional
    public AuthResponse signup(SignupRequest req) {
        // Stored normalised, compared case-insensitively. "Aman@x.com" and
        // "aman@x.com" are one inbox, so they must be one account - otherwise a
        // project invite can land on the wrong one.
        String email = normalise(req.email());
        if (req.password().getBytes(StandardCharsets.UTF_8).length > 72) {
            // BCrypt's limit is bytes, and a Hindi letter is three of them.
            throw new BadRequestException("password: too long - at most 72 bytes");
        }
        if (users.existsByEmailIgnoreCase(email)) {
            throw new IllegalStateException("Email already registered");
        }
        User user = new User();
        user.setEmail(email);
        user.setPasswordHash(encoder.encode(req.password()));
        user.setName(req.name());
        user.setProvider(User.LOCAL_PROVIDER);

        User saved = users.save(user);
        return new AuthResponse(jwt.generateToken(saved.getId(), saved.getEmail()),
                saved.getId(), saved.getEmail());
    }

    public AuthResponse login(LoginRequest req) {
        // Identical message on EVERY failure path, so a caller cannot use the
        // response to learn which emails exist, which are Google accounts, or
        // which were deleted.
        User user = users.findByEmailIgnoreCaseAndDeletedAtIsNull(normalise(req.email())).orElse(null);
        if (user == null) {
            // The same BCrypt work as for a real account: otherwise an unknown email answers
            // faster, and the clock says what the message was careful not to.
            encoder.matches(req.password(), decoyHash);
            throw new BadCredentialsException("Invalid email or password");
        }

        // An account created through an identity provider has no password to
        // match against. encoder.matches(x, null) would throw, not return false.
        if (user.getPasswordHash() == null || !encoder.matches(req.password(), user.getPasswordHash())) {
            throw new BadCredentialsException("Invalid email or password");
        }

        return new AuthResponse(jwt.generateToken(user.getId(), user.getEmail()),
                user.getId(), user.getEmail());
    }

    static String normalise(String email) {
        return email == null ? null : email.trim().toLowerCase(Locale.ROOT);
    }
}
