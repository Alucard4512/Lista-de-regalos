const crypto = require("node:crypto");

const {
  getSupabase,
  getFlowConfig,
  firmarFlow,
  responderJSON
} = require("./_shared");

exports.handler = async function (event) {
  if (event.httpMethod !== "POST") {
    return responderJSON(405, {
      error: "Método no permitido"
    });
  }

  let commerceOrder = null;
  let supabase = null;
  let reservaConfirmada = false;
  let rechazoDefinitivo = false;

  try {
    const datos = JSON.parse(event.body || "{}");

    const regaloId = String(datos.regaloId || "").trim();
    const correo = String(datos.correo || "").trim();
    const montoSolicitado = Number(datos.monto);

    if (!regaloId || !correo) {
      return responderJSON(400, {
        error: "Faltan datos para crear el pago."
      });
    }

    if (
      correo.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)
    ) {
      return responderJSON(400, {
        error: "Ingresa un correo electrónico válido."
      });
    }

    supabase = getSupabase();
    const flow = getFlowConfig();

    const apiKey = flow.apiKey.trim();
    const secretKey = flow.secretKey.trim();
    const apiUrl = flow.apiUrl.trim().replace(/\/+$/, "");
    const baseUrl = flow.baseUrl.trim().replace(/\/+$/, "");

    if (!apiKey || !secretKey) {
      throw new Error("Credenciales de Flow vacías.");
    }

    console.log("Configuración Flow:", {
      apiUrl,
      apiKeyLength: apiKey.length,
      secretKeyLength: secretKey.length
    });

    const { data: regalo, error: errorRegalo } =
      await supabase
        .from("gifts")
        .select("id, name, price, status")
        .eq("id", regaloId)
        .single();

    if (errorRegalo || !regalo) {
      return responderJSON(404, {
        error: "El regalo seleccionado no existe."
      });
    }

    if (
      regaloId !== "regalo-especial" &&
      regalo.status !== "available"
    ) {
      return responderJSON(409, {
        error: "Esta experiencia ya no está disponible."
      });
    }

    const monto =
      regaloId === "regalo-especial"
        ? montoSolicitado
        : Number(regalo.price);

    if (
      !Number.isSafeInteger(monto) ||
      monto < 1000 ||
      monto > 1000000
    ) {
      return responderJSON(400, {
        error: "El monto del regalo no es válido."
      });
    }

    commerceOrder =
      `${regaloId}-${crypto.randomUUID()}`;

    const { data: reservado, error: errorReserva } =
      await supabase.rpc("reserve_gift", {
        p_gift_id: regaloId,
        p_order: commerceOrder,
        p_amount: monto,
        p_email: correo
      });

    if (errorReserva) {
      console.error("Error reservando:", errorReserva);

      return responderJSON(500, {
        error: "No se pudo reservar el regalo."
      });
    }

    if (reservado !== true) {
      return responderJSON(409, {
        error: "La experiencia ya está reservada o regalada."
      });
    }

    reservaConfirmada = true;

    const params = {
      apiKey,
      commerceOrder,
      subject: `Regalo matrimonio - ${regalo.name}`,
      currency: "CLP",
      amount: monto,
      email: correo,
      urlConfirmation:
        `${baseUrl}/api/flow-confirmacion`,
      urlReturn:
        `${baseUrl}/resultado`
    };

    params.s = firmarFlow(params, secretKey);

    const respuesta = await fetch(
      `${apiUrl}/payment/create`,
      {
        method: "POST",
        headers: {
          "Content-Type":
            "application/x-www-form-urlencoded",
          "Accept": "application/json"
        },
        body: new URLSearchParams(params).toString()
      }
    );

    const textoRespuesta = await respuesta.text();

    let resultado;

    try {
      resultado = JSON.parse(textoRespuesta);
    } catch {
      console.error("Respuesta inválida de Flow:", {
        httpStatus: respuesta.status
      });

      throw new Error("Flow devolvió una respuesta inválida.");
    }

    if (
      !respuesta.ok ||
      !resultado.url ||
      !resultado.token
    ) {
      console.error("Detalle del error de Flow:", {
        httpStatus: respuesta.status,
        code: resultado.code,
        message: resultado.message
      });

      // Liberar únicamente ante el rechazo explícito
      // de autenticación que hemos identificado.
      if (
        respuesta.status === 401 &&
        Number(resultado.code) === 501 &&
        /apikey not found/i.test(
          String(resultado.message || "")
        ) &&
        !resultado.token
      ) {
        rechazoDefinitivo = true;
      }

      throw new Error(
        `Flow rechazó el pago: ${
          resultado.code || respuesta.status
        }`
      );
    }

    const { error: errorGuardar } = await supabase
      .from("gift_orders")
      .update({
        flow_token: resultado.token,
        flow_order: String(resultado.flowOrder || "")
      })
      .eq("commerce_order", commerceOrder)
      .eq("status", "pending");

    if (errorGuardar) {
      console.error(
        "Pago creado, pero no se guardó su token:",
        errorGuardar
      );

      return responderJSON(500, {
        error:
          "No pudimos completar el registro del pago. Contacta a los novios antes de reintentar."
      });
    }

    return responderJSON(200, {
      ok: true,
      checkoutUrl:
        `${resultado.url}${
          resultado.url.includes("?") ? "&" : "?"
        }` +
        new URLSearchParams({
          token: resultado.token
        }).toString(),
      commerceOrder,
      flowOrder: resultado.flowOrder
    });

  } catch (error) {
    console.error("Error creando pago:", error);

    if (
      commerceOrder &&
      supabase &&
      reservaConfirmada &&
      rechazoDefinitivo
    ) {
      try {
        const { data, error: errorLiberar } =
          await supabase.rpc("release_gift_order", {
            p_order: commerceOrder
          });

        if (errorLiberar || data === false) {
          console.error(
            "No se pudo liberar el regalo:",
            errorLiberar || "Liberación rechazada"
          );
        } else {
          console.log(
            "Solicitud de liberación ejecutada:",
            commerceOrder
          );
        }

      } catch (errorLiberacion) {
        console.error(
          "Error liberando reserva:",
          errorLiberacion
        );
      }

    } else if (commerceOrder && reservaConfirmada) {
      console.error(
        "Revisar orden pendiente:",
        commerceOrder
      );
    }

    return responderJSON(500, {
      error:
        "No se pudo iniciar el pago. Inténtalo más tarde."
    });
  }
};

  } catch (error) {
    console.error("Error creando pago:", error);

    // Solo liberamos automáticamente cuando
    // no se ha confirmado la creación del pago.
    // La conciliación de errores inciertos
    // se realizará antes de producción.
    if (commerceOrder && supabase) {
      console.error(
        "Revisar orden pendiente:",
        commerceOrder
      );
    }

    return responderJSON(500, {
      error:
        "No se pudo iniciar el pago. Inténtalo más tarde."
    });
  }
};
