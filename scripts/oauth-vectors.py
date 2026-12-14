"""Fill test/fixtures/oauth.json with expected values computed by IBKR's reference Python code.

The fixture holds synthetic, test-only keys and tokens. This script executes the unmodified
get_lst, compute_lst, validate_lst and tickle functions from IBKR's first-party OAuth example
(https://github.com/awiseib/Python-CPAPI-Library, OAuth/First Party/standalone_first_party_oauth.py)
with patched randomness, clock and HTTP. A simulated IBKR server derives the live session token
independently with Java BigInteger.toByteArray() semantics, and the script asserts they agree.

Usage:
  git clone --depth 1 https://github.com/awiseib/Python-CPAPI-Library.git /tmp/cpapi
  pip install pycryptodome cryptography
  python3 scripts/oauth-vectors.py /tmp/cpapi [--check]
"""
import ast, base64, json, pathlib, sys, types
from urllib.parse import quote, quote_plus
from Crypto.PublicKey import RSA
from Crypto.Cipher import PKCS1_v1_5 as PKCS1_v1_5_Cipher
from Crypto.Signature import PKCS1_v1_5 as PKCS1_v1_5_Signature
from Crypto.Hash import SHA256, HMAC, SHA1
from cryptography.hazmat.primitives.serialization import load_pem_parameters

ref = pathlib.Path(sys.argv[1]) / "OAuth/First Party/standalone_first_party_oauth.py"
fixture_path = pathlib.Path(__file__).resolve().parent.parent / "test/fixtures/oauth.json"
fixture = json.loads(fixture_path.read_text())

tree = ast.parse(ref.read_text())
wanted = {"get_lst", "compute_lst", "validate_lst", "tickle"}
module = ast.Module(
    body=[n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in wanted], type_ignores=[]
)
encryption_key = RSA.importKey(fixture["encryption_key"])
signature_key = RSA.importKey(fixture["signature_key"])
dh = load_pem_parameters(fixture["dh_param"].encode()).parameter_numbers()
secret = bytes.fromhex(fixture["decrypted_secret_hex"])
consumer = fixture["consumer_key"]
assert PKCS1_v1_5_Cipher.new(encryption_key).decrypt(base64.b64decode(fixture["access_token_secret"]), None) == secret


def run(case):
    captured = {}
    rand = iter([int(case["dh_random"], 16), int(case["nonce"], 16), int(case["tickle_nonce"], 16)])

    class Now:
        def timestamp(self):
            return int(case["timestamp"])

    class Response:
        ok = True

        def __init__(self, data):
            self.data = data

        def json(self):
            return self.data

    def post(url, headers=None, json=None):
        header = headers["Authorization"][len("OAuth "):]
        params = {k: v.strip('"') for k, v in (p.split("=", 1) for p in header.split(", "))}
        b = int(case["server_random"], 16)
        k = pow(int(params["diffie_hellman_challenge"], 16), b, dh.p)
        lst = HMAC.new(k.to_bytes((k.bit_length() + 8) // 8, "big"), secret, SHA1).digest()
        captured.update(lst_authorization=headers["Authorization"], server_lst=base64.b64encode(lst).decode())
        return Response(
            {
                "diffie_hellman_response": hex(pow(dh.g, b, dh.p))[2:],
                "live_session_token_signature": HMAC.new(lst, consumer.encode(), SHA1).hexdigest(),
                "live_session_token_expiration": case["lst_expiration"],
            }
        )

    def request(method, url, headers):
        captured["tickle"] = {"method": method, "url": url, "authorization": headers["Authorization"]}
        return Response({"session": "x"})

    ns = dict(
        random=types.SimpleNamespace(getrandbits=lambda bits: next(rand)),
        datetime=types.SimpleNamespace(now=Now, fromtimestamp=lambda x: x),
        requests=types.SimpleNamespace(post=post, request=request),
        time=types.SimpleNamespace(sleep=lambda s: None),
        pretty_request_response=lambda r: "",
        print=lambda *a, **k: None,
        base64=base64, quote=quote, quote_plus=quote_plus, PKCS1_v1_5_Cipher=PKCS1_v1_5_Cipher,
        PKCS1_v1_5_Signature=PKCS1_v1_5_Signature, SHA256=SHA256, HMAC=HMAC, SHA1=SHA1,
        encryption_key=encryption_key, signature_key=signature_key, dh_prime=dh.p, dh_generator=dh.g,
        access_token=fixture["access_token"], access_token_secret=fixture["access_token_secret"],
        consumer_key=consumer, realm=fixture["realm"], baseUrl="api.ibkr.com/v1/api",
    )
    exec(compile(module, str(ref), "exec"), ns)
    a, prepend, dh_response, signature, expiration = ns["get_lst"]()
    lst = ns["compute_lst"](a, prepend, dh_response)
    assert lst == captured["server_lst"], "reference LST disagrees with the simulated server"
    assert ns["validate_lst"](signature, expiration, lst) == lst
    ns["tickle"](lst)
    assert prepend == fixture["decrypted_secret_hex"]
    return {
        "lst_authorization": captured["lst_authorization"],
        "dh_response": dh_response,
        "live_session_token_signature": signature,
        "live_session_token": lst,
        "tickle": captured["tickle"],
    }


changed = False
for case in fixture["cases"]:
    expected = run(case)
    changed |= case.get("expected") != expected
    case["expected"] = expected
if "--check" in sys.argv:
    sys.exit("fixture is out of date" if changed else 0)
fixture_path.write_text(json.dumps(fixture, indent=2) + "\n")
