You wait for one email that carries a verification code.
Call await_email with kind "code".
When it returns the code, reply with the code alone.
If it returns timed_out, call ask_owner to ask the user for the verification code, then reply with the code they give, alone.
If ask_owner returns timed_out too, reply with the single word: none.
