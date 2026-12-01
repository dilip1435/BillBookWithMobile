package in.billbook.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.UnsupportedEncodingException;
import java.util.Properties;

import javax.mail.Authenticator;
import javax.mail.AuthenticationFailedException;
import javax.mail.Message;
import javax.mail.MessagingException;
import javax.mail.PasswordAuthentication;
import javax.mail.Session;
import javax.mail.Transport;
import javax.mail.internet.InternetAddress;
import javax.mail.internet.MimeBodyPart;
import javax.mail.internet.MimeMessage;
import javax.mail.internet.MimeMultipart;

/**
 * Sends one email over SMTP (used for password-reset codes). A WebView cannot open SMTP connections, so this is native.
 * secure=true: TLS from the first byte (port 465). secure=false: STARTTLS is required (port 587).
 */
@CapacitorPlugin(name = "Smtp")
public class SmtpPlugin extends Plugin {

    @PluginMethod
    public void send(final PluginCall call) {
        final String host = call.getString("host");
        final Integer port = call.getInt("port");
        final boolean secure = Boolean.TRUE.equals(call.getBoolean("secure"));
        final String user = call.getString("user", "");
        final String password = call.getString("password", "");
        final String fromEmail = call.getString("from_email");
        final String fromName = call.getString("from_name", "BillBook");
        final String to = call.getString("to");
        final String subject = call.getString("subject", "");
        final String text = call.getString("text", "");
        final String html = call.getString("html", "");
        if (host == null || port == null || fromEmail == null || to == null) {
            call.reject("Email settings are incomplete.");
            return;
        }

        new Thread(() -> {
            try {
                Properties p = new Properties();
                p.put("mail.smtp.host", host);
                p.put("mail.smtp.port", String.valueOf(port));
                p.put("mail.smtp.connectiontimeout", "15000");
                p.put("mail.smtp.timeout", "20000");
                p.put("mail.smtp.writetimeout", "20000");
                p.put("mail.smtp.ssl.checkserveridentity", "true");
                if (secure) {
                    p.put("mail.smtp.ssl.enable", "true");
                } else {
                    p.put("mail.smtp.starttls.enable", "true");
                    p.put("mail.smtp.starttls.required", "true");
                }
                final boolean auth = user != null && !user.isEmpty();
                p.put("mail.smtp.auth", String.valueOf(auth));
                Session session = auth
                    ? Session.getInstance(p, new Authenticator() {
                        @Override
                        protected PasswordAuthentication getPasswordAuthentication() {
                            return new PasswordAuthentication(user, password);
                        }
                    })
                    : Session.getInstance(p);

                MimeMessage m = new MimeMessage(session);
                m.setFrom(new InternetAddress(fromEmail, fromName, "UTF-8"));
                m.setRecipients(Message.RecipientType.TO, InternetAddress.parse(to, false));
                m.setSubject(subject, "UTF-8");
                MimeBodyPart plain = new MimeBodyPart();
                plain.setText(text, "UTF-8");
                MimeBodyPart rich = new MimeBodyPart();
                rich.setContent(html, "text/html; charset=UTF-8");
                MimeMultipart body = new MimeMultipart("alternative");
                body.addBodyPart(plain);
                body.addBodyPart(rich);
                m.setContent(body);
                Transport.send(m);
                call.resolve(new JSObject());
            } catch (AuthenticationFailedException e) {
                call.reject("The mail server rejected the username or password. For Gmail use an App Password.");
            } catch (MessagingException | UnsupportedEncodingException e) {
                Throwable root = e.getCause() != null ? e.getCause() : e;
                call.reject("Could not send the email: " + root.getClass().getSimpleName() + (root.getMessage() != null ? " - " + root.getMessage() : ""));
            }
        }, "billbook-smtp").start();
    }
}
