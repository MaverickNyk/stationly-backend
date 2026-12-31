import { Resend } from 'resend';
import { welcomeEmailHtml } from '../templates/welcomeEmailTemplate';
import { forgotPasswordEmailHtml } from '../templates/forgotPasswordTemplate';
import { verifyEmailHtml } from '../templates/verifyEmailTemplate';
import { waitlistEmailHtml } from '../templates/waitlistEmailTemplate';
import { androidLaunchNotificationHtml } from '../templates/androidLaunchNotificationTemplate';
import { iosLaunchNotificationHtml } from '../templates/iosLaunchNotificationTemplate';
import { isStaging, getGreetingName } from '../utils/formatters';
import { db } from '../config/firebase';
import * as admin from 'firebase-admin';
import { EmailUsage } from '../admin/email/emailStores';

const resend = new Resend(process.env.RESEND_API_KEY);
const FROM = 'Stationly <info@stationly.co.uk>';
const pfx = () => isStaging() ? '[Staging] ' : '';

export class EmailService {
    /**
     * Logs a send to `emailLogs` and counts it against the Resend quota. Not
     * awaited, so a slow log never slows a send. Also used by the support
     * receipts (services/supportReceipt), which send through their own client.
     */
    static logEmail(emailType: string, recipient: string, subject: string, status: 'success' | 'error', errorMsg?: string, bcc?: string[]): Promise<void> {
        return this.logEmailToFirestore(emailType, recipient, subject, status, errorMsg, bcc);
    }

    /** Returns the write, already caught, for callers that must wait for it (scripts). Never rejects. */
    private static logEmailToFirestore(emailType: string, recipient: string, subject: string, status: 'success' | 'error', errorMsg?: string, bcc?: string[]): Promise<void> {
        // Count against Resend's transactional quota (each recipient is one email).
        // Best effort: it must never get in the way of the log below.
        let counted: Promise<void> = Promise.resolve();
        try { if (status === 'success') counted = EmailUsage.record(1 + (bcc?.length || 0)); } catch { /* counter only */ }
        const logged = db.collection('emailLogs').add({
            emailType,
            recipient,
            bcc: bcc || null,
            subject,
            status,
            errorMsg: errorMsg || null,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        }).then(() => undefined).catch(err => {
            console.error('[EmailService] Failed to log email to Firestore asynchronously:', err);
        });
        return Promise.all([counted, logged]).then(() => undefined);
    }

    static async sendWelcomeEmail(email: string, name: string, platform?: string): Promise<void> {
        const greetingName = getGreetingName(name, email);
        const subject = `${pfx()}Welcome to Stationly, ${greetingName}`;
        try {
            const { error } = await resend.emails.send({
                from: FROM,
                to: email,
                subject,
                html: welcomeEmailHtml(greetingName, platform),
            });
            if (error) {
                console.error('[EmailService] Failed to send welcome email:', error);
                this.logEmailToFirestore('welcome', email, subject, 'error', error.message || JSON.stringify(error));
            } else {
                this.logEmailToFirestore('welcome', email, subject, 'success');
            }
        } catch (err: any) {
            console.error('[EmailService] Failed to send welcome email (exception):', err);
            this.logEmailToFirestore('welcome', email, subject, 'error', err.message || String(err));
        }
    }

    static async sendPasswordResetEmail(email: string, name: string, resetLink: string): Promise<void> {
        const subject = `${pfx()}Reset your Stationly password`;
        try {
            const { error } = await resend.emails.send({
                from: FROM,
                to: email,
                subject,
                html: forgotPasswordEmailHtml(name, resetLink),
            });
            if (error) {
                this.logEmailToFirestore('password_reset', email, subject, 'error', error.message || JSON.stringify(error));
                throw new Error(error.message || JSON.stringify(error));
            }
            this.logEmailToFirestore('password_reset', email, subject, 'success');
        } catch (err: any) {
            console.error('[EmailService] Failed to send password reset email:', err);
            this.logEmailToFirestore('password_reset', email, subject, 'error', err.message || String(err));
            throw err;
        }
    }

    static async sendVerifyEmail(email: string, name: string, verifyLink: string): Promise<void> {
        const greetingName = getGreetingName(name, email);
        const subject = `${pfx()}Verify your Stationly email`;
        try {
            const { error } = await resend.emails.send({
                from: FROM,
                to: email,
                subject,
                html: verifyEmailHtml(greetingName, verifyLink),
            });
            if (error) {
                this.logEmailToFirestore('verify_email', email, subject, 'error', error.message || JSON.stringify(error));
                throw new Error(error.message || JSON.stringify(error));
            }
            this.logEmailToFirestore('verify_email', email, subject, 'success');
        } catch (err: any) {
            console.error('[EmailService] Failed to send verification email:', err);
            this.logEmailToFirestore('verify_email', email, subject, 'error', err.message || String(err));
            throw err;
        }
    }

    static async sendWaitlistEmail(email: string): Promise<void> {
        const subject = `${pfx()}You're on the list — Stationly for iOS`;
        try {
            const { error } = await resend.emails.send({
                from: FROM,
                to: email,
                subject,
                html: waitlistEmailHtml(),
            });
            if (error) {
                console.error('[EmailService] Failed to send waitlist email:', error);
                this.logEmailToFirestore('waitlist', email, subject, 'error', error.message || JSON.stringify(error));
            } else {
                this.logEmailToFirestore('waitlist', email, subject, 'success');
            }
        } catch (err: any) {
            console.error('[EmailService] Failed to send waitlist email (exception):', err);
            this.logEmailToFirestore('waitlist', email, subject, 'error', err.message || String(err));
        }
    }

    static async sendAndroidLaunchNotificationEmail(email: string, bcc?: string[]): Promise<void> {
        const subject = `${pfx()}The wait is over: Stationly is live on Android!`;
        try {
            const { error } = await resend.emails.send({
                from: FROM,
                to: email,
                bcc: bcc,
                subject,
                html: androidLaunchNotificationHtml(),
            });
            if (error) {
                console.error(`[EmailService] Failed to send Android launch notification email to ${email}:`, error);
                this.logEmailToFirestore('android_launch', email, subject, 'error', error.message || JSON.stringify(error), bcc);
            } else {
                this.logEmailToFirestore('android_launch', email, subject, 'success', undefined, bcc);
            }
        } catch (err: any) {
            console.error(`[EmailService] Failed to send Android launch notification email (exception) to ${email}:`, err);
            this.logEmailToFirestore('android_launch', email, subject, 'error', err.message || String(err), bcc);
        }
    }

    /**
     * An email to the team (not a user), such as the National Rail timetable
     * reminder. Unlike the user emails it throws when the send fails, so the
     * caller can try again later. Logged and counted like the rest.
     */
    static async sendInternalEmail(emailType: string, to: string, email: { subject: string; html: string; text?: string }): Promise<void> {
        const subject = `${pfx()}${email.subject}`;
        let failure: string | null = null;
        try {
            const { error } = await resend.emails.send({ from: FROM, to, subject, html: email.html, text: email.text });
            if (error) failure = error.message || JSON.stringify(error);
        } catch (e: any) {
            failure = e?.message || String(e);
        }
        // Awaited (unlike the user emails): a script that exits straight after
        // would otherwise cut the log and the usage count off (PR #214 review).
        if (failure) {
            await this.logEmailToFirestore(emailType, to, subject, 'error', failure);
            throw new Error(failure);
        }
        await this.logEmailToFirestore(emailType, to, subject, 'success');
    }

    static async sendIosLaunchNotificationEmail(email: string, bcc?: string[]): Promise<void> {
        const subject = `${pfx()}Stationly’s next chapter: live on the Apple App Store 🚇`;
        try {
            const { error } = await resend.emails.send({
                from: FROM,
                to: email,
                bcc: bcc,
                subject,
                html: iosLaunchNotificationHtml(),
            });
            if (error) {
                console.error(`[EmailService] Failed to send iOS launch notification email to ${email}:`, error);
                this.logEmailToFirestore('ios_launch', email, subject, 'error', error.message || JSON.stringify(error), bcc);
            } else {
                this.logEmailToFirestore('ios_launch', email, subject, 'success', undefined, bcc);
            }
        } catch (err: any) {
            console.error(`[EmailService] Failed to send iOS launch notification email (exception) to ${email}:`, err);
            this.logEmailToFirestore('ios_launch', email, subject, 'error', err.message || String(err), bcc);
        }
    }
}
