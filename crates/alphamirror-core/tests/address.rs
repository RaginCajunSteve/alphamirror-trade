use alphamirror_core::address::*;
use serde_json::{Value, json};

#[test]
fn node_address_parity() -> Result<(), serde_json::Error> {
    let cases: Vec<Value> = serde_json::from_str(include_str!("address.json"))?;
    for case in cases {
        let input = case["input"].as_str().unwrap();
        let payload = match decode_stellar_str_key(input) {
            Ok(StrKey::Account(bytes) | StrKey::Contract(bytes)) => json!(bytes),
            Ok(StrKey::Muxed(bytes)) => json!(bytes.as_slice()),
            Err(_) => Value::Null,
        };
        assert_eq!(
            json!({
                "input": input, "chain": detect_address_chain(input),
            "alpha": is_alpha_wallet(input),
                "evm": is_evm_address(input), "solana": is_solana_address(input),
                "xrpl": is_xrpl_address(input), "tron": is_tron_address(input),
                "tronCheck": is_valid_tron_address(input), "stellar": is_stellar_address(input),
                "contract": is_stellar_contract_id(input), "muxed": is_stellar_muxed_address(input),
                "payload": payload,
            }),
            case,
            "{input:?}"
        );
    }
    Ok(())
}
